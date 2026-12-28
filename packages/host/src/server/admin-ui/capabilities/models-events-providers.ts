export const ADMIN_UI_CAP_MODELS_EVENTS_PROVIDERS_JS = `
  function bindConnectedProviderCardEvents(saveCfg) {
    var openCards = document.querySelectorAll('[data-open-provider-detail]');
    for (var oc = 0; oc < openCards.length; oc++) {
      openCards[oc].onclick = function (ev) {
        if (ev && ev.target && ev.target.closest && ev.target.closest('[data-sync-provider-card]')) return;
        var pid = this.getAttribute('data-open-provider-detail');
        if (pid) openProviderDetailModal(pid);
      };
      openCards[oc].onkeydown = function (ev) {
        if (ev && (ev.key === 'Enter' || ev.key === ' ')) {
          ev.preventDefault();
          var pid = this.getAttribute('data-open-provider-detail');
          if (pid) openProviderDetailModal(pid);
        }
      };
    }

    var syncCardBtns = document.querySelectorAll('[data-sync-provider-card]');
    for (var sc = 0; sc < syncCardBtns.length; sc++) {
      syncCardBtns[sc].onclick = async function (ev) {
        if (ev && ev.stopPropagation) ev.stopPropagation();
        var pid = this.getAttribute('data-sync-provider-card');
        var btn = this;
        btn.disabled = true;
        try {
          var res = await api('/model/sync', { method: 'POST', body: JSON.stringify({ providerId: pid, autoImportChatProfiles: true }) });
          if (res.syncedCatalog) {
            state.syncedCatalogs = state.syncedCatalogs || {};
            state.syncedCatalogs[pid] = res.syncedCatalog;
          }
          if (res.config) state.modelResp.config = res.config;
          var ids = res.modelIds || (res.models || []).map(function (m) { return m.id; });
          toast(t('已同步模型数: ', 'Synced models: ') + ids.length, 'success');
          render();
        } catch (err) {
          toast((err && err.message) || t('同步失败', 'Sync failed'), 'danger');
        } finally {
          btn.disabled = false;
        }
      };
    }

    var addProvInlineBtn = document.getElementById('addProviderInlineBtn');
    if (addProvInlineBtn) addProvInlineBtn.onclick = function () { openProviderModal(null); };

    var searchModelsEl = document.getElementById('modelsSearchInput');
    if (searchModelsEl) {
      var modelComposing = false;
      var modelSearchTimer = null;
      var updateModelsList = function () {
        state.modelsSearch = searchModelsEl.value;
        var pos = searchModelsEl.selectionStart;
        var cfg = state.modelResp && state.modelResp.config;
        if (!cfg) return;
        var defRoute = cfg.defaultRoute || { profileId: '', effort: 'default', fallbacks: [] };
        renderPartial('modelsProviderList', renderModelsProviderListHtml(cfg, defRoute), function () {
          bindConnectedProviderCardEvents(saveCfg);
        });
        var refocused = document.getElementById('modelsSearchInput');
        if (refocused) {
          refocused.focus();
          try {
            var pPos = typeof pos === 'number' ? pos : refocused.value.length;
            refocused.setSelectionRange(pPos, pPos);
          } catch (e) {}
        }
      };
      var scheduleModelsList = function () {
        if (modelSearchTimer) clearTimeout(modelSearchTimer);
        modelSearchTimer = setTimeout(updateModelsList, 120);
      };
      searchModelsEl.addEventListener('compositionstart', function () { modelComposing = true; });
      searchModelsEl.addEventListener('compositionend', function () { modelComposing = false; scheduleModelsList(); });
      searchModelsEl.oninput = function () {
        if (modelComposing) return;
        scheduleModelsList();
      };
    }
  }

  function bindModelsProviderListEvents(saveCfg, scopeEl) {
    var root = scopeEl || document;
    root._pdmSaveCfg = saveCfg;
    if (root._pdmDelegated) return;
    root._pdmDelegated = true;

    var getSaveCfg = function () { return root._pdmSaveCfg || saveCfg; };
    var getActivePid = function () { return scopeEl ? (state.activeProviderDetailId || null) : null; };
    var notifyRefresh = function () {
      var ap = getActivePid();
      if (scopeEl && ap) {
        refreshProviderDetailModal(ap, getSaveCfg());
      } else {
        render();
      }
    };
    var getMediaSecForMod = function (mod) {
      var mc = state.mediaConfig || {};
      if (mod === 'image') return mc.imageGen;
      if (mod === 'video') return mc.videoGen;
      if (mod === 'tts') return mc.tts;
      if (mod === 'stt') return mc.stt;
      if (mod === 'realtime') return mc.realtimeVoice;
      return null;
    };

    var searchComposing = false;
    var searchTimers = {};
    var runProvSearch = function (inp) {
      if (!inp) return;
      var pid = inp.getAttribute('data-prov-model-search');
      if (!pid) return;
      state.providerModelSearches = state.providerModelSearches || {};
      state.providerModelSearches[pid] = inp.value;
      state.providerModelLimit = state.providerModelLimit || {};
      state.providerModelLimit[pid] = 0;
      refreshProviderModelsSlot(pid);
    };

    root.addEventListener('compositionstart', function (ev) {
      var inp = ev.target && ev.target.closest ? ev.target.closest('[data-prov-model-search]') : null;
      if (inp) searchComposing = true;
    });
    root.addEventListener('compositionend', function (ev) {
      var inp = ev.target && ev.target.closest ? ev.target.closest('[data-prov-model-search]') : null;
      if (!inp) return;
      searchComposing = false;
      var pid = inp.getAttribute('data-prov-model-search');
      if (searchTimers[pid]) clearTimeout(searchTimers[pid]);
      runProvSearch(inp);
    });
    root.addEventListener('input', function (ev) {
      var inp = ev.target && ev.target.closest ? ev.target.closest('[data-prov-model-search]') : null;
      if (!inp || searchComposing) return;
      var pid = inp.getAttribute('data-prov-model-search');
      if (searchTimers[pid]) clearTimeout(searchTimers[pid]);
      searchTimers[pid] = setTimeout(function () { runProvSearch(inp); }, 120);
    });

    root.addEventListener('change', async function (ev) {
      var target = ev.target;
      if (!target || !target.closest) return;
      var protoSel = target.closest('[data-key-protocol]');
      if (protoSel) {
        var pid = protoSel.getAttribute('data-key-protocol');
        var kid = protoSel.getAttribute('data-key-id');
        var proto = protoSel.value || 'any';
        var cfg = JSON.parse(JSON.stringify(state.modelResp.config));
        var prov = (cfg.providers || []).find(function (x) { return x.id === pid; });
        if (!prov || !Array.isArray(prov.apiKeys)) return;
        prov.apiKeys = prov.apiKeys.map(function (k) { return k.id === kid ? Object.assign({}, k, { protocol: proto }) : k; });
        await getSaveCfg()(cfg, false, { refreshMode: 'accounts' });
      }
    });

    root.addEventListener('click', async function (ev) {
      var tEl = ev.target;
      if (!tEl || !tEl.closest) return;
      var el;

      if ((el = tEl.closest('[data-toggle-secret-vis]'))) {
        var inpId = el.getAttribute('data-toggle-secret-vis');
        var sInp = inpId ? document.getElementById(inpId) : null;
        if (sInp) {
          var show = sInp.type === 'password';
          sInp.type = show ? 'text' : 'password';
          el.textContent = show ? t('隐藏', 'Hide') : t('显示', 'Show');
        }
        return;
      }

      if ((el = tEl.closest('[data-apply-default]'))) {
        if (ev.stopPropagation) ev.stopPropagation();
        var pidA = el.getAttribute('data-apply-default');
        var targetMod = el.getAttribute('data-apply-target');
        var modelId = el.getAttribute('data-apply-model');
        var dname = el.getAttribute('data-apply-name') || modelId;
        try {
          var resA = await api('/model/providers/' + encodeURIComponent(pidA) + '/apply-default', {
            method: 'POST',
            body: JSON.stringify({ target: targetMod, model: modelId, displayName: dname })
          });
          if (resA.config) state.modelResp.config = resA.config;
          if (resA.mediaConfig) state.mediaConfig = resA.mediaConfig;
          var labelMap = {
            chat: t('默认对话模型', 'default Chat model'),
            decision: t('快速决策门控 (decisionGate)', 'Decision Gate'),
            image: t('默认生图模型', 'default Image model'),
            video: t('默认视频模型', 'default Video model'),
            stt: t('默认语音识别 (STT)', 'default STT model'),
            tts: t('默认语音合成 (TTS)', 'default TTS model'),
            realtime: t('默认实时语音', 'default Realtime model')
          };
          toast(t('已设为', 'Set as ') + (labelMap[targetMod] || targetMod) + ': ' + dname, 'success');
          refreshProviderModelsSlot(pidA);
        } catch (err) { toast((err && err.message) || t('设置失败', 'Failed'), 'danger'); }
        return;
      }

      if ((el = tEl.closest('[data-toggle-model-chip]'))) {
        var pidC = el.getAttribute('data-toggle-model-chip');
        var midC = el.getAttribute('data-model-id');
        var mnameC = el.getAttribute('data-model-name') || midC;
        var mctxC = Number(el.getAttribute('data-model-ctx')) || 128000;
        var cfgC = JSON.parse(JSON.stringify(state.modelResp.config));
        var existingC = cfgC.profiles.find(function (pr) { return pr.providerId === pidC && pr.model === midC; });
        if (existingC) {
          if (cfgC.profiles.length <= 1) return toast(t('至少保留一个模型档案', 'Keep at least one profile'), 'warning');
          cfgC.profiles = cfgC.profiles.filter(function (pr) { return pr.id !== existingC.id; });
          pruneRemovedProfilesFromRoutes(cfgC);
        } else {
          var provC = cfgC.providers.find(function (p) { return p.id === pidC; });
          var liveEffC = getCatalogModelEfforts(pidC, midC);
          var profEffC = liveEffC ? ['default'].concat(liveEffC.filter(function (e) { return e !== 'default'; })) : ['default', 'low', 'medium', 'high'];
          cfgC.profiles.push({
            id: 'prof-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 5),
            name: ((provC && provC.name) || pidC) + ' · ' + mnameC,
            providerId: pidC,
            model: midC,
            efforts: profEffC,
            contextWindowTokens: mctxC,
            summaryThresholdTokens: Math.round(mctxC * 0.75)
          });
        }
        await getSaveCfg()(cfgC, false, { optimistic: true, refreshMode: 'models' });
        return;
      }

      if ((el = tEl.closest('[data-toggle-media-enabled]'))) {
        var pidM = el.getAttribute('data-toggle-media-enabled');
        var modM = el.getAttribute('data-media-mod');
        var midM = el.getAttribute('data-model-id');
        var cfgM = JSON.parse(JSON.stringify(state.modelResp.config));
        var provM = (cfgM.providers || []).find(function (x) { return x.id === pidM; });
        if (!provM) return;
        var catByModM = getProviderCatalogByModality(pidM, cfgM);
        var allModItemsM = catByModM[modM] || [];
        var curListM = getProviderMediaEnabledIds(provM, modM, allModItemsM, getMediaSecForMod(modM));
        var idxM = curListM.indexOf(midM);
        if (idxM >= 0) curListM.splice(idxM, 1);
        else curListM.push(midM);
        provM.enabledMediaModels = provM.enabledMediaModels || {};
        provM.enabledMediaModels[modM] = curListM;
        await getSaveCfg()(cfgM, false, { optimistic: true, refreshMode: 'models' });
        return;
      }

      if ((el = tEl.closest('[data-prov-filter]'))) {
        var pidF = el.getAttribute('data-prov-filter');
        var valF = el.getAttribute('data-filter-val') || 'provider';
        state.providerFilters = state.providerFilters || {};
        state.providerFilters[pidF] = valF;
        state.providerModelLimit = state.providerModelLimit || {};
        state.providerModelLimit[pidF] = 0;
        refreshProviderModelsSlot(pidF);
        return;
      }

      if ((el = tEl.closest('[data-expand-more-models]'))) {
        var pidEM = el.getAttribute('data-expand-more-models');
        var baseLim = Number(el.getAttribute('data-base-limit') || 18);
        state.providerModelLimit = state.providerModelLimit || {};
        var curLim = Number(state.providerModelLimit[pidEM] || 0);
        state.providerModelLimit[pidEM] = (curLim > baseLim ? curLim : baseLim) + 60;
        refreshProviderModelsSlot(pidEM);
        return;
      }

      if ((el = tEl.closest('[data-expand-all-models]'))) {
        var pidEA = el.getAttribute('data-expand-all-models');
        var totalEA = Number(el.getAttribute('data-total-count') || 9999);
        state.providerModelLimit = state.providerModelLimit || {};
        state.providerModelLimit[pidEA] = totalEA + 1;
        refreshProviderModelsSlot(pidEA);
        return;
      }

      if ((el = tEl.closest('[data-collapse-models]'))) {
        var pidCL = el.getAttribute('data-collapse-models');
        state.providerModelLimit = state.providerModelLimit || {};
        state.providerModelLimit[pidCL] = 0;
        refreshProviderModelsSlot(pidCL);
        return;
      }

      if ((el = tEl.closest('[data-toggle-model-expand]'))) {
        var pidEX = el.getAttribute('data-toggle-model-expand');
        state.providerModelLimit = state.providerModelLimit || {};
        state.providerModelLimit[pidEX] = Number(state.providerModelLimit[pidEX] || 0) > 0 ? 0 : 9999;
        refreshProviderModelsSlot(pidEX);
        return;
      }

      if ((el = tEl.closest('[data-toggle-media-expand]'))) {
        var mKey = el.getAttribute('data-toggle-media-expand');
        var nextLim = Number(el.getAttribute('data-media-next-limit') || 0);
        state.providerMediaLimit = state.providerMediaLimit || {};
        state.providerMediaLimit[mKey] = nextLim;
        refreshProviderModelsSlot(getActivePid() || mKey.split(':')[0]);
        return;
      }

      if ((el = tEl.closest('[data-prov-clear-filter]'))) {
        var pidCF = el.getAttribute('data-prov-clear-filter');
        state.providerModelSearches = state.providerModelSearches || {};
        state.providerModelSearches[pidCF] = '';
        state.providerFilters = state.providerFilters || {};
        state.providerFilters[pidCF] = 'provider';
        state.providerModelLimit = state.providerModelLimit || {};
        state.providerModelLimit[pidCF] = 0;
        var sInpCF = root.querySelector('[data-prov-model-search="' + pidCF + '"]');
        if (sInpCF) sInpCF.value = '';
        refreshProviderModelsSlot(pidCF);
        return;
      }

      if ((el = tEl.closest('[data-toggle-prof-list]'))) {
        var pidPL = el.getAttribute('data-toggle-prof-list');
        state.providerProfListOpen = state.providerProfListOpen || {};
        state.providerProfListOpen[pidPL] = !state.providerProfListOpen[pidPL];
        refreshProviderModelsSlot(pidPL);
        return;
      }

      if ((el = tEl.closest('[data-toggle-prov-adv]'))) {
        var pidAV = el.getAttribute('data-toggle-prov-adv');
        state.providerAdvOpen = state.providerAdvOpen || {};
        state.providerAdvOpen[pidAV] = !state.providerAdvOpen[pidAV];
        refreshProviderDetailModal(getActivePid() || pidAV, getSaveCfg(), { syncList: false });
        return;
      }

      if ((el = tEl.closest('[data-apply-ctx]'))) {
        var ctxVal = Number(el.getAttribute('data-ctx-val')) || 128000;
        var ctxInp = document.getElementById('pdmCtxInput');
        if (ctxInp) {
          ctxInp.value = (ctxVal >= 1000000 && ctxVal % 1000000 === 0 ? ((ctxVal / 1000000) + 'm') : (Math.round(ctxVal / 1000) + 'k'));
        }
        var ctxSibs = root.querySelectorAll('[data-apply-ctx]');
        for (var j1 = 0; j1 < ctxSibs.length; j1++) ctxSibs[j1].classList.toggle('active', ctxSibs[j1] === el);
        return;
      }

      if ((el = tEl.closest('[data-pdm-maxout-pill]'))) {
        var moVal = Number(el.getAttribute('data-pdm-maxout-pill') || 0);
        var moInp = document.getElementById('pdmMaxOutInput');
        if (moInp && moVal > 0) moInp.value = (moVal >= 1024 ? (Math.round(moVal / 1024) + 'k') : String(moVal));
        var moSibs = root.querySelectorAll('[data-pdm-maxout-pill]');
        for (var j2 = 0; j2 < moSibs.length; j2++) moSibs[j2].classList.toggle('active', moSibs[j2] === el);
        return;
      }

      if ((el = tEl.closest('[data-pdm-sum-pill]'))) {
        var smVal = Number(el.getAttribute('data-pdm-sum-pill') || 0);
        var smInp = document.getElementById('pdmSummaryThreshInput');
        if (smInp && smVal > 0) smInp.value = (smVal >= 1000000 && smVal % 1000000 === 0 ? ((smVal / 1000000) + 'm') : (Math.round(smVal / 1000) + 'k'));
        var smSibs = root.querySelectorAll('[data-pdm-sum-pill]');
        for (var j3 = 0; j3 < smSibs.length; j3++) smSibs[j3].classList.toggle('active', smSibs[j3] === el);
        return;
      }

      if ((el = tEl.closest('[data-toggle-add-key]'))) {
        var pidAK = el.getAttribute('data-toggle-add-key');
        state.providerAddKeyOpen = state.providerAddKeyOpen || {};
        state.providerAddKeyOpen[pidAK] = !state.providerAddKeyOpen[pidAK];
        state.providerEditKeyId = state.providerEditKeyId || {};
        state.providerEditKeyId[pidAK] = '';
        refreshProviderAccountsSlot(pidAK);
        return;
      }

      if ((el = tEl.closest('[data-submit-add-key]'))) {
        var pidSAK = el.getAttribute('data-submit-add-key');
        var valEl = document.getElementById('newApiKeyVal_' + pidSAK);
        var secret = cleanApiKeyInput(valEl ? valEl.value : '');
        if (!secret) return toast(t('请输入 API 密钥', 'Enter an API key'), 'warning');
        if (isLikelyUrlAsApiKey(secret)) return toast(t('API Key 不能是网址，请粘贴有效的 API 密钥 (例如 sk-or-v1-...)', 'API Key cannot be a URL'), 'warning');
        var label = (document.getElementById('newApiKeyLabel_' + pidSAK) || {}).value || '';
        var proto = (document.getElementById('newApiKeyProto_' + pidSAK) || {}).value || 'any';
        var conc = Number((document.getElementById('newApiKeyConc_' + pidSAK) || {}).value || 0);
        var spend = Number((document.getElementById('newApiKeySpend_' + pidSAK) || {}).value || 0);
        var cfgK = JSON.parse(JSON.stringify(state.modelResp.config));
        var provK = (cfgK.providers || []).find(function (x) { return x.id === pidSAK; });
        if (!provK) return;
        var listK = Array.isArray(provK.apiKeys) ? provK.apiKeys.slice() : [];
        if (listK.length === 0 && provK.hasApiKey) {
          listK.push({ id: 'key-primary', protocol: 'any', active: false });
        }
        listK.forEach(function (k) { k.active = false; });
        listK.push({
          id: 'key-' + Date.now().toString(36),
          label: label.trim() || undefined,
          apiKey: secret,
          protocol: proto,
          concurrencyLimit: conc > 0 ? Math.round(conc) : undefined,
          spendLimitUsd: spend > 0 ? spend : undefined,
          active: true
        });
        provK.apiKeys = listK;
        state.providerAddKeyOpen = state.providerAddKeyOpen || {};
        state.providerAddKeyOpen[pidSAK] = false;
        if (state.providerCredits) delete state.providerCredits[pidSAK];
        if (state.providerLastTestResult) delete state.providerLastTestResult[pidSAK];
        await getSaveCfg()(cfgK, t('已添加 API 密钥', 'API key added'), { refreshMode: 'accounts' });
        return;
      }

      if ((el = tEl.closest('[data-edit-key-inline]'))) {
        var pidEK = el.getAttribute('data-edit-key-inline');
        var kidEK = el.getAttribute('data-key-id') || '';
        state.providerEditKeyId = state.providerEditKeyId || {};
        state.providerEditKeyId[pidEK] = state.providerEditKeyId[pidEK] === kidEK ? '' : kidEK;
        state.providerAddKeyOpen = state.providerAddKeyOpen || {};
        state.providerAddKeyOpen[pidEK] = false;
        refreshProviderAccountsSlot(pidEK);
        return;
      }

      if ((el = tEl.closest('[data-cancel-edit-key]'))) {
        var pidCK = el.getAttribute('data-cancel-edit-key');
        state.providerEditKeyId = state.providerEditKeyId || {};
        state.providerEditKeyId[pidCK] = '';
        refreshProviderAccountsSlot(pidCK);
        return;
      }

      if ((el = tEl.closest('[data-submit-edit-key]'))) {
        var pidSEK = el.getAttribute('data-submit-edit-key');
        var kidSEK = el.getAttribute('data-key-id') || '';
        var eValEl = document.getElementById('editApiKeyVal_' + pidSEK + '_' + kidSEK);
        var eSecret = cleanApiKeyInput(eValEl ? eValEl.value : '');
        if (eSecret && isLikelyUrlAsApiKey(eSecret)) {
          return toast(t('API Key 不能是网址，请粘贴有效的 API 密钥 (例如 sk-or-v1-...)', 'API Key cannot be a URL'), 'warning');
        }
        var eLabel = ((document.getElementById('editApiKeyLabel_' + pidSEK + '_' + kidSEK) || {}).value || '').trim();
        var eProto = (document.getElementById('editApiKeyProto_' + pidSEK + '_' + kidSEK) || {}).value || 'any';
        var eConcRaw = ((document.getElementById('editApiKeyConc_' + pidSEK + '_' + kidSEK) || {}).value || '').trim();
        var eSpendRaw = ((document.getElementById('editApiKeySpend_' + pidSEK + '_' + kidSEK) || {}).value || '').trim();
        var eConc = eConcRaw === '' ? null : Number(eConcRaw);
        var eSpend = eSpendRaw === '' ? null : Number(eSpendRaw);
        var cfgEK = JSON.parse(JSON.stringify(state.modelResp.config));
        var provEK = (cfgEK.providers || []).find(function (x) { return x.id === pidSEK; });
        if (!provEK) return;
        var listEK = Array.isArray(provEK.apiKeys) && provEK.apiKeys.length > 0
          ? provEK.apiKeys.slice()
          : [{ id: kidSEK || 'key-primary', protocol: eProto, active: true }];
        var updatedActive = false;
        listEK = listEK.map(function (k, idx) {
          if (k.id !== kidSEK && !(kidSEK === 'key-primary' && listEK.length === 1 && idx === 0)) return k;
          var nextEntry = Object.assign({}, k, {
            label: eLabel || null,
            protocol: eProto,
            concurrencyLimit: eConc === null ? null : (eConc > 0 ? Math.round(eConc) : 0),
            spendLimitUsd: eSpend === null ? null : (eSpend > 0 ? eSpend : 0)
          });
          if (eSecret) {
            nextEntry.apiKey = eSecret;
            delete nextEntry.keyPreview;
          }
          if (k.active !== false) updatedActive = true;
          return nextEntry;
        });
        provEK.apiKeys = listEK;
        if (eSecret && (updatedActive || listEK.length === 1)) {
          provEK.apiKey = eSecret;
          delete provEK.keyPreview;
        }
        state.providerEditKeyId = state.providerEditKeyId || {};
        state.providerEditKeyId[pidSEK] = '';
        if (eSecret) {
          if (state.providerCredits) delete state.providerCredits[pidSEK];
          if (state.providerLastTestResult) delete state.providerLastTestResult[pidSEK];
        }
        await getSaveCfg()(cfgEK, t('密钥已更新', 'API key updated'), { refreshMode: 'accounts' });
        return;
      }

      if ((el = tEl.closest('[data-key-activate]'))) {
        var pidKA = el.getAttribute('data-key-activate');
        var kidKA = el.getAttribute('data-key-id');
        var cfgKA = JSON.parse(JSON.stringify(state.modelResp.config));
        var provKA = (cfgKA.providers || []).find(function (x) { return x.id === pidKA; });
        if (!provKA || !Array.isArray(provKA.apiKeys)) return;
        provKA.apiKeys = provKA.apiKeys.map(function (k) { return Object.assign({}, k, { active: k.id === kidKA }); });
        if (state.providerCredits) delete state.providerCredits[pidKA];
        if (state.providerLastTestResult) delete state.providerLastTestResult[pidKA];
        await getSaveCfg()(cfgKA, t('已切换当前使用密钥', 'Switched active key'), { refreshMode: 'accounts' });
        return;
      }

      if ((el = tEl.closest('[data-key-del]'))) {
        var pidKD = el.getAttribute('data-key-del');
        var kidKD = el.getAttribute('data-key-id');
        var cfgKD = JSON.parse(JSON.stringify(state.modelResp.config));
        var provKD = (cfgKD.providers || []).find(function (x) { return x.id === pidKD; });
        if (!provKD || !Array.isArray(provKD.apiKeys)) return;
        provKD.apiKeys = provKD.apiKeys.filter(function (k) { return k.id !== kidKD; });
        if (provKD.apiKeys.length > 0 && !provKD.apiKeys.some(function (k) { return k.active; })) {
          provKD.apiKeys[0].active = true;
        }
        await getSaveCfg()(cfgKD, t('已移除密钥', 'Removed API key'), { refreshMode: 'accounts' });
        return;
      }

      if ((el = tEl.closest('[data-key-copy]'))) {
        var copyVal = el.getAttribute('data-key-copy') || '';
        if (navigator.clipboard && copyVal) navigator.clipboard.writeText(copyVal).catch(function () {});
        toast(t('已复制密钥掩码标识', 'Copied key mask'), 'info');
        return;
      }

      if ((el = tEl.closest('[data-check-or-credits]'))) {
        var pidCR = el.getAttribute('data-check-or-credits');
        var kidCR = el.getAttribute('data-key-id') || '';
        state.providerCredits = state.providerCredits || {};
        state.providerCredits[pidCR] = { loading: true };
        refreshProviderAccountsSlot(pidCR);
        try {
          var resCR = await api('/model/providers/' + encodeURIComponent(pidCR) + '/credits', {
            method: 'POST',
            body: JSON.stringify({ keyId: kidCR || undefined })
          });
          state.providerCredits[pidCR] = resCR;
        } catch (err) {
          state.providerCredits[pidCR] = { ok: false, error: (err && err.message) || t('查询失败', 'Failed') };
        }
        refreshProviderAccountsSlot(pidCR);
        return;
      }

      if ((el = tEl.closest('[data-test-profile]'))) {
        var prIdT = el.getAttribute('data-test-profile');
        if (!prIdT) return;
        var origTxt = el.textContent;
        el.disabled = true;
        el.textContent = t('测试中...', 'Testing...');
        var testRes;
        try {
          testRes = await api('/model/test', { method: 'POST', body: JSON.stringify({ profileId: prIdT }) });
        } catch (e) {
          testRes = { ok: false, error: (e && e.message) || t('测试失败', 'Test failed') };
        }
        state.profileTestResults[prIdT] = testRes;
        var apT = getActivePid();
        if (apT) {
          state.providerLastTestResult = state.providerLastTestResult || {};
          state.providerLastTestResult[apT] = testRes;
        }
        if (testRes && testRes.ok) {
          toast(t('测试成功 (', 'Test OK (') + String(testRes.latencyMs || 0) + 'ms)' + (testRes.replyPreview ? (': ' + String(testRes.replyPreview).slice(0, 60)) : ''), 'success');
        } else {
          toast(t('测试失败：', 'Test failed: ') + String((testRes && (testRes.error || testRes.message)) || 'Error').slice(0, 140), 'danger');
        }
        el.disabled = false;
        el.textContent = origTxt;
        if (apT) refreshProviderModelsSlot(apT);
        else notifyRefresh();
        return;
      }

      if ((el = tEl.closest('[data-prov-add-model]'))) {
        var pidAM = el.getAttribute('data-prov-add-model');
        var inpAM = (scopeEl && scopeEl.querySelector('#addModelInput_' + pidAM)) || document.getElementById('addModelInput_' + pidAM);
        var midAM = inpAM ? inpAM.value.trim() : '';
        if (!midAM) return toast(t('请输入模型 ID', 'Enter a model ID'), 'warning');
        try {
          var resAM = await api('/model/providers/' + encodeURIComponent(pidAM) + '/custom-model', {
            method: 'POST',
            body: JSON.stringify({ model: midAM, enableProfile: true })
          });
          if (resAM.syncedCatalog) {
            state.syncedCatalogs = state.syncedCatalogs || {};
            state.syncedCatalogs[pidAM] = resAM.syncedCatalog;
          }
          if (resAM.config) state.modelResp.config = resAM.config;
          if (inpAM) inpAM.value = '';
          toast(t('已添加模型: ', 'Added model: ') + midAM, 'success');
          refreshProviderModelsSlot(pidAM);
        } catch (err) { toast((err && err.message) || t('添加失败', 'Add failed'), 'danger'); }
        return;
      }

      if ((el = tEl.closest('[data-sync-provider], [data-sync-provider-inline]'))) {
        var pidSP = el.getAttribute('data-sync-provider') || el.getAttribute('data-sync-provider-inline');
        el.disabled = true;
        try {
          var resSP;
          try {
            resSP = await api('/model/sync', { method: 'POST', body: JSON.stringify({ providerId: pidSP, autoImportChatProfiles: true }) });
          } catch (err) {
            resSP = await api('/model/catalog', { method: 'POST', body: JSON.stringify({ providerId: pidSP }) });
          }
          if (resSP.syncedCatalog) {
            state.syncedCatalogs = state.syncedCatalogs || {};
            state.syncedCatalogs[pidSP] = resSP.syncedCatalog;
          }
          if (resSP.config) state.modelResp.config = resSP.config;
          var idsSP = resSP.modelIds || (resSP.models || []).map(function (m) { return m.id; });
          toast(t('已同步模型数: ', 'Synced models: ') + idsSP.length, 'success');
          if (el.hasAttribute('data-sync-provider') && !resSP.syncedCatalog && idsSP.length > 0) {
            openSyncedModelsModal(pidSP, idsSP);
          } else {
            notifyRefresh();
          }
        } catch (e) { toast((e && e.message) || t('同步失败', 'Sync failed'), 'danger'); }
        finally { el.disabled = false; }
        return;
      }

      if ((el = tEl.closest('[data-prov-select-all]'))) {
        var pidSA = el.getAttribute('data-prov-select-all');
        var cfgSA = JSON.parse(JSON.stringify(state.modelResp.config));
        var provSA = cfgSA.providers.find(function (p) { return p.id === pidSA; });
        var catByModSA = getProviderCatalogByModality(pidSA, cfgSA);
        var profileByModelSA = {};
        cfgSA.profiles.filter(function (pr) { return pr.providerId === pidSA; }).forEach(function (pr) { profileByModelSA[pr.model] = pr; });
        var curFilterSA = (state.providerFilters && state.providerFilters[pidSA]) || 'provider';
        var searchQSA = (state.providerModelSearches && state.providerModelSearches[pidSA]) || '';
        var visibleChatSA = filterProviderModelsList(catByModSA.chat, {
          filter: curFilterSA,
          searchQ: searchQSA,
          modality: 'chat',
          isSelectedFn: function (m) { return Boolean(profileByModelSA[m.id]); }
        });
        var MAX_BULK_CHAT = 80;
        var targetListSA = visibleChatSA.slice(0, MAX_BULK_CHAT);
        var addedSA = 0;
        targetListSA.forEach(function (m) {
          if (!cfgSA.profiles.some(function (pr) { return pr.providerId === pidSA && pr.model === m.id; })) {
            var ctxSA = m.contextWindowTokens || 128000;
            var profEffSA = (Array.isArray(m.efforts) && m.efforts.length > 0)
              ? ['default'].concat(m.efforts.filter(function (e) { return e !== 'default'; }))
              : ['default', 'low', 'medium', 'high'];
            cfgSA.profiles.push({
              id: 'prof-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6),
              name: ((provSA && provSA.name) || pidSA) + ' · ' + (m.displayName || m.id),
              providerId: pidSA,
              model: m.id,
              efforts: profEffSA,
              contextWindowTokens: ctxSA,
              summaryThresholdTokens: Math.round(ctxSA * 0.75)
            });
            addedSA++;
          }
        });
        if (addedSA === 0) return toast(t('当前筛选下的对话模型已全部选中', 'All visible chat models already selected'), 'info');
        var msgSA = visibleChatSA.length > MAX_BULK_CHAT
          ? t('已选中前 ' + addedSA + ' 个对话模型（上限 ' + MAX_BULK_CHAT + '，可先搜索筛选）', 'Selected ' + addedSA + ' chat models (cap ' + MAX_BULK_CHAT + ', filter to narrow)')
          : t('已选中 ' + addedSA + ' 个对话模型', 'Selected ' + addedSA + ' chat models');
        await getSaveCfg()(cfgSA, msgSA, { optimistic: true, refreshMode: 'models' });
        return;
      }

      if ((el = tEl.closest('[data-prov-clear-all]'))) {
        var pidCA = el.getAttribute('data-prov-clear-all');
        var cfgCA = JSON.parse(JSON.stringify(state.modelResp.config));
        var catByModCA = getProviderCatalogByModality(pidCA, cfgCA);
        var profileByModelCA = {};
        cfgCA.profiles.filter(function (pr) { return pr.providerId === pidCA; }).forEach(function (pr) { profileByModelCA[pr.model] = pr; });
        var curFilterCA = (state.providerFilters && state.providerFilters[pidCA]) || 'provider';
        var searchQCA = (state.providerModelSearches && state.providerModelSearches[pidCA]) || '';
        var visibleChatCA = filterProviderModelsList(catByModCA.chat, {
          filter: curFilterCA,
          searchQ: searchQCA,
          modality: 'chat',
          isSelectedFn: function (m) { return Boolean(profileByModelCA[m.id]); }
        });
        var targetModelSetCA = {};
        visibleChatCA.forEach(function (m) { targetModelSetCA[m.id] = true; });
        var defPidCA = cfgCA.defaultRoute && cfgCA.defaultRoute.profileId;
        var keptDefaultCA = false;
        var removedCA = 0;
        var nextProfilesCA = cfgCA.profiles.filter(function (pr) {
          if (pr.providerId !== pidCA || !targetModelSetCA[pr.model]) return true;
          if (pr.id === defPidCA) {
            keptDefaultCA = true;
            return true;
          }
          removedCA++;
          return false;
        });
        if (nextProfilesCA.length === 0) {
          return toast(t('至少保留 1 个系统默认模型档案', 'Keep at least 1 default model profile'), 'warning');
        }
        if (removedCA === 0) {
          return toast(keptDefaultCA
            ? t('默认主模型保留未取消，当前无其他可取消模型', 'Default primary model is kept; no other models to clear')
            : t('当前筛选下无可取消的对话模型', 'No selected chat models in current filter'), 'info');
        }
        cfgCA.profiles = nextProfilesCA;
        pruneRemovedProfilesFromRoutes(cfgCA);
        var msgCA = keptDefaultCA
          ? t('已取消 ' + removedCA + ' 个对话模型（默认主模型保留未取消）', 'Cleared ' + removedCA + ' chat models (default kept)')
          : t('已取消 ' + removedCA + ' 个对话模型', 'Cleared ' + removedCA + ' chat models');
        await getSaveCfg()(cfgCA, msgCA, { optimistic: true, refreshMode: 'models' });
        return;
      }

      if ((el = tEl.closest('[data-media-select-all]'))) {
        var pidMS = el.getAttribute('data-media-select-all');
        var modMS = el.getAttribute('data-media-mod');
        var cfgMS = JSON.parse(JSON.stringify(state.modelResp.config));
        var provMS = (cfgMS.providers || []).find(function (x) { return x.id === pidMS; });
        if (!provMS) return;
        var catByModMS = getProviderCatalogByModality(pidMS, cfgMS);
        var allModItemsMS = catByModMS[modMS] || [];
        var curListMS = getProviderMediaEnabledIds(provMS, modMS, allModItemsMS, getMediaSecForMod(modMS));
        var enabledSetMS = {};
        curListMS.forEach(function (id) { enabledSetMS[id] = true; });
        var curFilterMS = (state.providerFilters && state.providerFilters[pidMS]) || 'provider';
        var searchQMS = (state.providerModelSearches && state.providerModelSearches[pidMS]) || '';
        var visibleItemsMS = filterProviderModelsList(allModItemsMS, {
          filter: curFilterMS,
          searchQ: searchQMS,
          modality: modMS,
          isSelectedFn: function (m) { return Boolean(enabledSetMS[m.id]); }
        });
        var addedMS = 0;
        visibleItemsMS.forEach(function (m) {
          if (!enabledSetMS[m.id]) {
            enabledSetMS[m.id] = true;
            curListMS.push(m.id);
            addedMS++;
          }
        });
        provMS.enabledMediaModels = provMS.enabledMediaModels || {};
        provMS.enabledMediaModels[modMS] = curListMS;
        if (addedMS === 0) return toast(t('当前列表已全部选中', 'All visible models already selected'), 'info');
        await getSaveCfg()(cfgMS, t('已选中 ' + addedMS + ' 个模型', 'Selected ' + addedMS + ' models'), { optimistic: true, refreshMode: 'models' });
        return;
      }

      if ((el = tEl.closest('[data-media-clear-all]'))) {
        var pidMC = el.getAttribute('data-media-clear-all');
        var modMC = el.getAttribute('data-media-mod');
        var cfgMC = JSON.parse(JSON.stringify(state.modelResp.config));
        var provMC = (cfgMC.providers || []).find(function (x) { return x.id === pidMC; });
        if (!provMC) return;
        var catByModMC = getProviderCatalogByModality(pidMC, cfgMC);
        var allModItemsMC = catByModMC[modMC] || [];
        var curListMC = getProviderMediaEnabledIds(provMC, modMC, allModItemsMC, getMediaSecForMod(modMC));
        var enabledSetMC = {};
        curListMC.forEach(function (id) { enabledSetMC[id] = true; });
        var curFilterMC = (state.providerFilters && state.providerFilters[pidMC]) || 'provider';
        var searchQMC = (state.providerModelSearches && state.providerModelSearches[pidMC]) || '';
        var visibleItemsMC = filterProviderModelsList(allModItemsMC, {
          filter: curFilterMC,
          searchQ: searchQMC,
          modality: modMC,
          isSelectedFn: function (m) { return Boolean(enabledSetMC[m.id]); }
        });
        var removeSetMC = {};
        visibleItemsMC.forEach(function (m) { removeSetMC[m.id] = true; });
        var nextListMC = curListMC.filter(function (id) { return !removeSetMC[id]; });
        var removedMC = curListMC.length - nextListMC.length;
        provMC.enabledMediaModels = provMC.enabledMediaModels || {};
        provMC.enabledMediaModels[modMC] = nextListMC;
        if (removedMC === 0 && curListMC.length === 0) return toast(t('当前没有已选中的模型', 'No models selected'), 'info');
        await getSaveCfg()(cfgMC, t('已取消选中 ' + removedMC + ' 个模型', 'Cleared ' + removedMC + ' models'), { optimistic: true, refreshMode: 'models' });
        return;
      }

      if ((el = tEl.closest('[data-add-profile-for]'))) {
        openProfileModal(null, el.getAttribute('data-add-profile-for'));
        return;
      }

      if ((el = tEl.closest('[data-edit-profile]'))) {
        var prIdEP = el.getAttribute('data-edit-profile');
        var profEP = (state.modelResp.config.profiles || []).find(function (p) { return p.id === prIdEP; });
        if (profEP) openProfileModal(profEP, profEP.providerId);
        return;
      }

      if ((el = tEl.closest('[data-edit-provider]'))) {
        var pidEP = el.getAttribute('data-edit-provider');
        var provEP = state.modelResp.config.providers.find(function (p) { return p.id === pidEP; });
        openProviderModal(provEP || null);
        return;
      }

      if ((el = tEl.closest('[data-del-provider]'))) {
        var pidDP = el.getAttribute('data-del-provider');
        var provDP = (state.modelResp.config.providers || []).find(function (p) { return p.id === pidDP; });
        confirmModal({
          title: t('删除模型服务商', 'Delete Provider'),
          message: t('确定删除服务商「' + ((provDP && provDP.name) || pidDP) + '」及其下所有模型档案吗？', 'Delete provider "' + ((provDP && provDP.name) || pidDP) + '" and all of its model profiles?'),
          confirmLabel: t('删除', 'Delete'),
          cancelLabel: t('取消', 'Cancel'),
          danger: true,
          onConfirm: async function () {
            var cfgDP = JSON.parse(JSON.stringify(state.modelResp.config));
            cfgDP.providers = cfgDP.providers.filter(function (p) { return p.id !== pidDP; });
            cfgDP.profiles = cfgDP.profiles.filter(function (pr) { return pr.providerId !== pidDP; });
            if (cfgDP.profiles.length === 0) return toast(t('至少保留一个模型档案', 'Keep at least one profile'), 'danger');
            pruneRemovedProfilesFromRoutes(cfgDP);
            await getSaveCfg()(cfgDP);
          }
        });
        return;
      }

      if ((el = tEl.closest('[data-add-custom-modality]'))) {
        var pidCM = el.getAttribute('data-add-custom-modality');
        var modCM = el.getAttribute('data-modality') || 'image';
        var bodyCM =
          '<form id="customModForm">' +
          '<div class="field-group"><label class="field-label">' + esc(t('模型 ID', 'Model ID')) + '</label><input class="input mono" id="cmModelId" placeholder="gpt-image-1 / whisper-1 / tts-1" required /></div>' +
          '<div class="field-group"><label class="field-label">' + esc(t('显示名称 (可选)', 'Display Name (optional)')) + '</label><input class="input" id="cmDisplayName" /></div>' +
          '<div class="field-group"><label class="row" style="gap:8px;font-size:13px">' + switchHtml('cmApplyNow', true) + '<span>' + esc(t('添加后立即设为默认', 'Apply as default immediately')) + '</span></label></div>' +
          '<div class="row" style="justify-content:flex-end;margin-top:14px"><button type="submit" class="btn btn-sm">' + esc(t('添加', 'Add')) + '</button></div>' +
          '</form>';
        openModal(t('添加 ', 'Add ') + modCM.toUpperCase() + t(' 模型', ' model'), bodyCM, function (close) {
          document.getElementById('customModForm').onsubmit = async function (e) {
            e.preventDefault();
            var midCM = document.getElementById('cmModelId').value.trim();
            var dnmCM = document.getElementById('cmDisplayName').value.trim();
            var applyNow = Boolean(document.getElementById('cmApplyNow') && document.getElementById('cmApplyNow').checked);
            try {
              var resCM = await api('/model/providers/' + encodeURIComponent(pidCM) + '/custom-model', {
                method: 'POST',
                body: JSON.stringify({ model: midCM, modality: modCM, displayName: dnmCM || undefined })
              });
              if (resCM.syncedCatalog) {
                state.syncedCatalogs = state.syncedCatalogs || {};
                state.syncedCatalogs[pidCM] = resCM.syncedCatalog;
              }
              if (resCM.config && state.modelResp) state.modelResp.config = resCM.config;
              if (applyNow) {
                var aRes = await api('/model/providers/' + encodeURIComponent(pidCM) + '/apply-default', {
                  method: 'POST',
                  body: JSON.stringify({ target: modCM, model: midCM, displayName: dnmCM || midCM })
                });
                if (aRes.config && state.modelResp) state.modelResp.config = aRes.config;
                if (aRes.mediaConfig) state.mediaConfig = aRes.mediaConfig;
              }
              close();
              toast(t('已添加并生效: ', 'Added: ') + midCM, 'success');
              render();
            } catch (err) { toast((err && err.message) || t('添加失败', 'Add failed'), 'danger'); }
          };
        });
        return;
      }

      if ((el = tEl.closest('[data-sync-pricing-catalog]'))) {
        el.disabled = true;
        try {
          var resPR = await api('/model/pricing/sync', { method: 'POST', body: JSON.stringify({ force: true }) });
          if (resPR.config) state.modelResp = Object.assign({}, state.modelResp, { config: resPR.config, pricingCatalogMeta: resPR.pricingCatalogMeta || resPR.meta });
          if (resPR.syncedCatalogs) state.syncedCatalogs = resPR.syncedCatalogs;
          if (resPR.ok) {
            toast(t('已同步 models.dev 价格表: ', 'Synced models.dev prices: ') + (resPR.meta ? resPR.meta.modelCount : 0) + t(' 款模型', ' models'), 'success');
          } else {
            toast(resPR.error || t('价格表同步失败', 'Pricing sync failed'), 'danger');
          }
          notifyRefresh();
        } catch (err) {
          toast((err && err.message) || t('价格表同步失败', 'Pricing sync failed'), 'danger');
        } finally {
          el.disabled = false;
        }
        return;
      }

      if ((el = tEl.closest('[data-quick-tune-profile]'))) {
        if (ev.stopPropagation) ev.stopPropagation();
        var prIdQT = el.getAttribute('data-quick-tune-profile');
        if (prIdQT) openQuickModelTuningModal(prIdQT);
        return;
      }

      if ((el = tEl.closest('[data-default-profile]'))) {
        var prIdDF = el.getAttribute('data-default-profile');
        var cfgDF = JSON.parse(JSON.stringify(state.modelResp.config));
        cfgDF.defaultRoute = cfgDF.defaultRoute || { profileId: prIdDF, effort: 'default', fallbacks: [] };
        cfgDF.defaultRoute.profileId = prIdDF;
        await getSaveCfg()(cfgDF);
        return;
      }

      if ((el = tEl.closest('[data-del-profile]'))) {
        var prIdDL = el.getAttribute('data-del-profile');
        var profDL = (state.modelResp.config.profiles || []).find(function (p) { return p.id === prIdDL; });
        confirmModal({
          title: t('删除模型档案', 'Delete Model Profile'),
          message: t('确定删除模型档案「' + ((profDL && profDL.name) || prIdDL) + '」吗？引用它的路由会自动清理。', 'Delete model profile "' + ((profDL && profDL.name) || prIdDL) + '"? Routes referencing it will be pruned.'),
          confirmLabel: t('删除', 'Delete'),
          cancelLabel: t('取消', 'Cancel'),
          danger: true,
          onConfirm: async function () {
            var cfgDL = JSON.parse(JSON.stringify(state.modelResp.config));
            var nextProfilesDL = cfgDL.profiles.filter(function (pr) { return pr.id !== prIdDL; });
            if (nextProfilesDL.length === 0) return toast(t('至少保留一个模型档案', 'Keep at least one profile'), 'danger');
            cfgDL.profiles = nextProfilesDL;
            pruneRemovedProfilesFromRoutes(cfgDL);
            await getSaveCfg()(cfgDL);
          }
        });
        return;
      }

      if (scopeEl) {
        if ((el = tEl.closest('[data-oauth-start]'))) {
          var opidS = el.getAttribute('data-oauth-start');
          var tplS = (state.subscriptionCatalog || []).find(function (x) { return x.oauthProviderId === opidS; })
            || (state.oauthCatalog || []).find(function (x) { return x.oauthProviderId === opidS; });
          if (tplS) openOAuthOnboardingModal(tplS);
          return;
        }
        if ((el = tEl.closest('[data-oauth-activate]'))) {
          var aidA = el.getAttribute('data-oauth-activate');
          try {
            await api('/model/oauth/accounts/' + encodeURIComponent(aidA) + '/activate', { method: 'POST', body: '{}' });
            toast(t('已切换当前使用账号', 'Switched active account'), 'success');
            await loadModels();
            notifyRefresh();
          } catch (err) { toast((err && err.message) || t('切换失败', 'Failed'), 'danger'); }
          return;
        }
        if ((el = tEl.closest('[data-oauth-refresh]'))) {
          var aidR = el.getAttribute('data-oauth-refresh');
          try {
            await api('/model/oauth/accounts/' + encodeURIComponent(aidR) + '/refresh', { method: 'POST', body: '{}' });
            toast(t('OAuth 令牌已刷新', 'OAuth token refreshed'), 'success');
            await loadModels();
            notifyRefresh();
          } catch (err) { toast((err && err.message) || t('刷新失败', 'Failed'), 'danger'); }
          return;
        }
        if ((el = tEl.closest('[data-oauth-disconnect]'))) {
          var aidD = el.getAttribute('data-oauth-disconnect');
          confirmModal({
            title: t('断开 OAuth 账号', 'Disconnect OAuth Account'),
            message: t('确定断开该 OAuth 授权账号吗？', 'Disconnect this OAuth account?'),
            confirmLabel: t('断开', 'Disconnect'),
            cancelLabel: t('取消', 'Cancel'),
            danger: true,
            onConfirm: async function () {
              await api('/model/oauth/accounts/' + encodeURIComponent(aidD), { method: 'DELETE' });
              toast(t('OAuth 账号已断开', 'OAuth account disconnected'), 'info');
              await loadModels();
              notifyRefresh();
            }
          });
          return;
        }
        if ((el = tEl.closest('[data-oauth-export]'))) {
          var aidE = el.getAttribute('data-oauth-export');
          window.open('/admin/api/model/oauth/accounts/' + encodeURIComponent(aidE) + '/export?download=1', '_blank', 'noopener');
          return;
        }
        if ((el = tEl.closest('[data-oauth-remote]'))) {
          var opidR = el.getAttribute('data-oauth-remote');
          var tplR = (state.subscriptionCatalog || []).find(function (x) { return x.oauthProviderId === opidR; })
            || (state.oauthCatalog || []).find(function (x) { return x.oauthProviderId === opidR; });
          if (tplR) openOAuthOnboardingModal(tplR);
          return;
        }
        if ((el = tEl.closest('[data-oauth-import-for]'))) {
          var fi = document.createElement('input');
          fi.type = 'file';
          fi.accept = '.json,application/json';
          fi.onchange = async function () {
            var file = fi.files && fi.files[0];
            if (!file) return;
            try {
              var parsed = JSON.parse(await file.text());
              var resI = await api('/model/oauth/accounts/import', { method: 'POST', body: JSON.stringify(parsed) });
              toast(t('账号导入成功，已同步模型数: ', 'Account imported, synced models: ') + (resI.syncedModelsCount || 0), 'success');
              await loadModels();
              notifyRefresh();
            } catch (err) { toast((err && err.message) || t('导入失败', 'Import failed'), 'danger'); }
          };
          fi.click();
          return;
        }
      }
    });
  }

`;
