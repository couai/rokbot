export const ADMIN_UI_CAP_MODELS_EVENTS_ROUTING_JS = `
  function bindModelEvents() {
    var saveCfg = async function (nextCfg) {
      state.modelResp = await api('/model', { method: 'PUT', body: JSON.stringify(nextCfg) });
      toast(t('模型与路由配置已应用', 'Model routing applied'), 'success');
      render();
    };

    var subTabBtns = document.querySelectorAll('[data-models-subtab]');
    for (var st = 0; st < subTabBtns.length; st++) {
      subTabBtns[st].onclick = async function () {
        var nextTab = this.getAttribute('data-models-subtab') || 'providers';
        state.modelsSubTab = nextTab;
        if (nextTab === 'routing' && (!state.bots || state.bots.length === 0) && !state.botsLoading) {
          state.botsLoading = true;
          render();
          try {
            var br = await api('/agents').catch(function () { return { agents: [] }; });
            state.bots = br.agents || [];
          } finally {
            state.botsLoading = false;
          }
        }
        render();
      };
    }

    var heroPickerBtn = document.getElementById('heroModelPickerBtn');
    if (heroPickerBtn) {
      heroPickerBtn.onclick = function () {
        var curDef = (state.modelResp && state.modelResp.config && state.modelResp.config.defaultRoute && state.modelResp.config.defaultRoute.profileId) || '';
        openModelPickerPopover(heroPickerBtn, {
          selectedProfileId: curDef,
          onSelect: async function (nextProfileId) {
            if (!nextProfileId) return;
            var cfg = JSON.parse(JSON.stringify(state.modelResp.config));
            cfg.defaultRoute = cfg.defaultRoute || { profileId: nextProfileId, effort: 'default', fallbacks: [] };
            cfg.defaultRoute.profileId = nextProfileId;
            await saveCfg(cfg);
          }
        });
      };
    }

    var syncPricingHeaderBtn = document.getElementById('syncPricingCatalogBtn');
    if (syncPricingHeaderBtn) {
      syncPricingHeaderBtn.onclick = async function () {
        syncPricingHeaderBtn.disabled = true;
        try {
          var sRes = await api('/model/pricing/sync', { method: 'POST', body: JSON.stringify({ force: true }) });
          if (sRes.config) state.modelResp = Object.assign({}, state.modelResp, { config: sRes.config, pricingCatalogMeta: sRes.pricingCatalogMeta || sRes.meta });
          if (sRes.syncedCatalogs) state.syncedCatalogs = sRes.syncedCatalogs;
          if (sRes.ok) {
            toast(t('已同步 models.dev 价格表: ', 'Synced models.dev prices: ') + (sRes.meta ? sRes.meta.modelCount : 0) + t(' 款模型', ' models'), 'success');
          } else {
            toast(sRes.error || t('价格表同步失败', 'Pricing sync failed'), 'danger');
          }
          render();
        } catch (err) {
          toast((err && err.message) || t('价格表同步失败', 'Pricing sync failed'), 'danger');
        } finally {
          syncPricingHeaderBtn.disabled = false;
        }
      };
    }

    var activeDefProfId = (state.modelResp && state.modelResp.config && state.modelResp.config.defaultRoute && state.modelResp.config.defaultRoute.profileId) || '';
    var activeDefProf = ((state.modelResp && state.modelResp.config && state.modelResp.config.profiles) || []).find(function (x) { return x.id === activeDefProfId; }) || null;
    var triggerHeroLookup = async function () {
      if (!activeDefProf) return;
      if (state.heroRefLookup && state.heroRefLookup.model === activeDefProf.model) return;
      try {
        var lk = await api('/model/pricing/lookup?model=' + encodeURIComponent(activeDefProf.model) + '&providerId=' + encodeURIComponent(activeDefProf.providerId || ''));
        if (lk && lk.ok) {
          state.heroRefLookup = lk;
          if (state.heroQuickEditTab) render();
        }
      } catch (e) { /* ignore */ }
    };

    var heroQuickCtxBtn = document.getElementById('heroQuickCtxBtn');
    if (heroQuickCtxBtn) {
      heroQuickCtxBtn.onclick = function () {
        state.heroQuickEditTab = state.heroQuickEditTab === 'ctx' ? null : 'ctx';
        render();
        if (state.heroQuickEditTab) void triggerHeroLookup();
      };
    }
    var heroQuickPriceBtn = document.getElementById('heroQuickPriceBtn');
    if (heroQuickPriceBtn) {
      heroQuickPriceBtn.onclick = function () {
        state.heroQuickEditTab = state.heroQuickEditTab === 'price' ? null : 'price';
        render();
        if (state.heroQuickEditTab) void triggerHeroLookup();
      };
    }
    var heroQuickCloseBtn = document.getElementById('heroQuickCloseBtn');
    if (heroQuickCloseBtn) {
      heroQuickCloseBtn.onclick = function () {
        state.heroQuickEditTab = null;
        render();
      };
    }
    var hqTabs = document.querySelectorAll('[data-hero-quick-tab]');
    for (var hqt = 0; hqt < hqTabs.length; hqt++) {
      hqTabs[hqt].onclick = function () {
        state.heroQuickEditTab = this.getAttribute('data-hero-quick-tab') || 'ctx';
        render();
      };
    }
    var heroCtxPresets = document.querySelectorAll('[data-hero-ctx-preset]');
    for (var hcp = 0; hcp < heroCtxPresets.length; hcp++) {
      heroCtxPresets[hcp].onclick = function () {
        var cv = Number(this.getAttribute('data-hero-ctx-preset') || 0);
        if (!cv) return;
        var ctxInp = document.getElementById('heroCtxInput');
        var sumInp = document.getElementById('heroSumInput');
        if (ctxInp) ctxInp.value = cv >= 1000000 && cv % 1000000 === 0 ? ((cv / 1000000) + 'm') : (Math.round(cv / 1000) + 'k');
        if (sumInp) sumInp.value = Math.round((cv * 0.75) / 1000) + 'k';
        for (var j = 0; j < heroCtxPresets.length; j++) heroCtxPresets[j].classList.toggle('active', heroCtxPresets[j] === this);
      };
    }
    var heroApplyRefCtxBtn = document.getElementById('heroApplyRefCtxBtn');
    if (heroApplyRefCtxBtn) {
      heroApplyRefCtxBtn.onclick = function () {
        var rk = state.heroRefLookup;
        if (!rk || !rk.contextWindowTokens) return;
        var ctxInp = document.getElementById('heroCtxInput');
        var sumInp = document.getElementById('heroSumInput');
        if (ctxInp) ctxInp.value = String(rk.contextWindowTokens);
        if (sumInp) sumInp.value = String(Math.round(rk.contextWindowTokens * 0.75));
      };
    }
    var heroCtxModeSel = document.getElementById('heroContextMode');
    bindContextModeInputs(heroCtxModeSel, document.getElementById('heroSumInput'), document.getElementById('heroContextModeHint'));
    var heroSaveCtxBtn = document.getElementById('heroSaveCtxBtn');
    if (heroSaveCtxBtn && activeDefProf) {
      heroSaveCtxBtn.onclick = async function () {
        var ctxRaw = (document.getElementById('heroCtxInput') || {}).value || '';
        var sumRaw = ((document.getElementById('heroSumInput') || {}).value || '').trim();
        var ctxTok = parseTokenShorthand(ctxRaw);
        if (!ctxTok || ctxTok < 1024) {
          toast(t('请输入有效的上下文窗口（例如 128k、200k、1m）', 'Enter a valid context window (e.g. 128k, 200k, 1m)'), 'danger');
          return;
        }
        var mode = heroCtxModeSel ? heroCtxModeSel.value : contextModeOf(activeDefProf);
        var inherits = mode === 'inherit';
        var sumTok = 0;
        if (!inherits) {
          if (sumRaw.endsWith('%')) {
            var pct = Number(sumRaw.slice(0, -1));
            if (Number.isFinite(pct) && pct > 0 && pct < 100) sumTok = Math.round(ctxTok * pct / 100);
          } else if (sumRaw) {
            sumTok = parseTokenShorthand(sumRaw);
          }
          if (!sumTok || sumTok >= ctxTok) sumTok = Math.round(ctxTok * 0.75);
        }
        // While inheriting, the profile keeps its own threshold; the global default decides at runtime.
        var ctxPatch = { contextWindowTokens: ctxTok, contextMode: mode };
        if (!inherits) ctxPatch.summaryThresholdTokens = sumTok;
        heroSaveCtxBtn.disabled = true;
        try {
          var pRes = await api('/model/profiles/' + encodeURIComponent(activeDefProf.id), {
            method: 'PATCH',
            body: JSON.stringify(ctxPatch)
          });
          if (pRes.config) state.modelResp = Object.assign({}, state.modelResp, pRes);
          if (pRes.syncedCatalogs) state.syncedCatalogs = pRes.syncedCatalogs;
          state.heroQuickEditTab = null;
          toast(t('已更新当前模型上下文: ', 'Updated active model context: ') + fmtShortCtx(ctxTok), 'success');
          render();
        } catch (err) {
          toast((err && err.message) || t('保存失败', 'Save failed'), 'danger');
        } finally {
          heroSaveCtxBtn.disabled = false;
        }
      };
    }
    var heroSavePriceBtn = document.getElementById('heroSavePriceBtn');
    if (heroSavePriceBtn && activeDefProf) {
      heroSavePriceBtn.onclick = async function () {
        var inpVal = Number((document.getElementById('heroPriceIn') || {}).value);
        var outVal = Number((document.getElementById('heroPriceOut') || {}).value);
        var crRaw = ((document.getElementById('heroPriceCR') || {}).value || '').trim();
        var cwRaw = ((document.getElementById('heroPriceCW') || {}).value || '').trim();
        if (!Number.isFinite(inpVal) || inpVal < 0 || !Number.isFinite(outVal) || outVal < 0) {
          toast(t('请输入有效的输入/输出价格', 'Enter valid input/output prices'), 'danger');
          return;
        }
        var pricingObj = { input: inpVal, output: outVal, currency: 'USD', source: 'custom' };
        if (crRaw !== '' && Number.isFinite(Number(crRaw)) && Number(crRaw) >= 0) pricingObj.cacheRead = Number(crRaw);
        if (cwRaw !== '' && Number.isFinite(Number(cwRaw)) && Number(cwRaw) >= 0) pricingObj.cacheWrite = Number(cwRaw);
        heroSavePriceBtn.disabled = true;
        try {
          var prRes = await api('/model/profiles/' + encodeURIComponent(activeDefProf.id), {
            method: 'PATCH',
            body: JSON.stringify({ pricing: pricingObj })
          });
          if (prRes.config) state.modelResp = Object.assign({}, state.modelResp, prRes);
          state.heroQuickEditTab = null;
          toast(t('已保存自定义模型价格', 'Custom model pricing saved'), 'success');
          render();
        } catch (err) {
          toast((err && err.message) || t('保存失败', 'Save failed'), 'danger');
        } finally {
          heroSavePriceBtn.disabled = false;
        }
      };
    }
    var heroResetPriceBtn = document.getElementById('heroResetPriceBtn');
    if (heroResetPriceBtn && activeDefProf) {
      heroResetPriceBtn.onclick = async function () {
        try {
          var rr = await api('/model/profiles/' + encodeURIComponent(activeDefProf.id), {
            method: 'PATCH',
            body: JSON.stringify({ resetPricing: true })
          });
          if (rr.config) state.modelResp = Object.assign({}, state.modelResp, rr);
          toast(t('已恢复参考价格', 'Restored reference pricing'), 'info');
          render();
        } catch (err) {
          toast((err && err.message) || t('恢复失败', 'Reset failed'), 'danger');
        }
      };
    }

    var pageTuneBtns = document.querySelectorAll('[data-quick-tune-profile]');
    for (var ptb = 0; ptb < pageTuneBtns.length; ptb++) {
      pageTuneBtns[ptb].onclick = function (ev) {
        if (ev && ev.stopPropagation) ev.stopPropagation();
        var prId = this.getAttribute('data-quick-tune-profile');
        if (prId) openQuickModelTuningModal(prId);
      };
    }

    var defRoutePickerBtn = document.getElementById('defRoutePickerBtn');
    if (defRoutePickerBtn) {
      defRoutePickerBtn.onclick = function () {
        openModelPickerPopover(defRoutePickerBtn, {
          onSelect: function (nextProfileId) {
            if (!nextProfileId) return;
            var cfg = state.modelResp.config;
            captureRoutingFormDraft(cfg);
            cfg.defaultRoute = cfg.defaultRoute || { profileId: nextProfileId, effort: 'default', fallbacks: [] };
            cfg.defaultRoute.profileId = nextProfileId;
            render();
          }
        });
      };
    }

    var fbPickers = document.querySelectorAll('[data-fb-picker]');
    for (var fbp = 0; fbp < fbPickers.length; fbp++) {
      fbPickers[fbp].onclick = function () {
        var btnEl = this;
        var idx = Number(btnEl.getAttribute('data-fb-picker'));
        openModelPickerPopover(btnEl, {
          onSelect: function (nextProfileId) {
            if (!nextProfileId) return;
            var cfg = state.modelResp.config;
            captureRoutingFormDraft(cfg);
            if (cfg.defaultRoute && cfg.defaultRoute.fallbacks && cfg.defaultRoute.fallbacks[idx]) {
              cfg.defaultRoute.fallbacks[idx].profileId = nextProfileId;
              render();
            }
          }
        });
      };
    }

    var scPickers = document.querySelectorAll('[data-sc-picker]');
    for (var scp = 0; scp < scPickers.length; scp++) {
      scPickers[scp].onclick = function () {
        var btnEl = this;
        var scKey = btnEl.getAttribute('data-sc-picker');
        openModelPickerPopover(btnEl, {
          allowInherit: true,
          onSelect: function (nextProfileId) {
            var cfg = state.modelResp.config;
            captureRoutingFormDraft(cfg);
            cfg.scenarioRoutes = cfg.scenarioRoutes || {};
            if (nextProfileId) {
              var prevSc = cfg.scenarioRoutes[scKey];
              var scDefEff = (cfg.defaultRoute && cfg.defaultRoute.effort) || 'default';
              cfg.scenarioRoutes[scKey] = { profileId: nextProfileId, effort: (prevSc && prevSc.effort) || scDefEff };
            } else {
              delete cfg.scenarioRoutes[scKey];
            }
            render();
          }
        });
      };
    }

    var botOvPickers = document.querySelectorAll('[data-bot-override-picker]');
    for (var bop = 0; bop < botOvPickers.length; bop++) {
      botOvPickers[bop].onclick = function () {
        var btnEl = this;
        var botId = btnEl.getAttribute('data-bot-override-picker');
        openModelPickerPopover(btnEl, {
          allowInherit: true,
          onSelect: function (nextProfileId) {
            var cfg = state.modelResp.config;
            captureRoutingFormDraft(cfg);
            cfg.botRoutes = cfg.botRoutes || {};
            if (nextProfileId) {
              var prevBr = cfg.botRoutes[botId];
              var botDefEff = (cfg.defaultRoute && cfg.defaultRoute.effort) || 'default';
              cfg.botRoutes[botId] = {
                profileId: nextProfileId,
                effort: (prevBr && prevBr.effort) || botDefEff,
                fallbacks: (prevBr && Array.isArray(prevBr.fallbacks)) ? prevBr.fallbacks : []
              };
            } else {
              delete cfg.botRoutes[botId];
            }
            render();
          }
        });
      };
    }

    var botVoicePickers = document.querySelectorAll('[data-bot-voice-picker]');
    for (var bvp = 0; bvp < botVoicePickers.length; bvp++) {
      botVoicePickers[bvp].onclick = function () {
        var btnEl = this;
        var botId = btnEl.getAttribute('data-bot-voice-picker');
        openModelPickerPopover(btnEl, {
          allowInherit: true,
          onSelect: function (nextProfileId) {
            var cfg = state.modelResp.config;
            captureRoutingFormDraft(cfg);
            cfg.botVoiceRoutes = cfg.botVoiceRoutes || {};
            if (nextProfileId) {
              var prevBvr = cfg.botVoiceRoutes[botId] || {};
              cfg.botVoiceRoutes[botId] = {
                profileId: nextProfileId,
                effort: prevBvr.effort || 'default'
              };
            } else {
              delete cfg.botVoiceRoutes[botId];
            }
            render();
          }
        });
      };
    }

    var botFbPickers = document.querySelectorAll('[data-bot-fb-picker]');
    for (var bfp = 0; bfp < botFbPickers.length; bfp++) {
      botFbPickers[bfp].onclick = function () {
        var btnEl = this;
        var botId = btnEl.getAttribute('data-bot-fb-picker');
        var fbIdx = Number(btnEl.getAttribute('data-bot-fb-index'));
        openModelPickerPopover(btnEl, {
          allowInherit: false,
          onSelect: function (nextProfileId) {
            if (!nextProfileId) return;
            var cfg = state.modelResp.config;
            captureRoutingFormDraft(cfg);
            var br = cfg.botRoutes && cfg.botRoutes[botId];
            if (br && Array.isArray(br.fallbacks) && br.fallbacks[fbIdx]) {
              br.fallbacks[fbIdx].profileId = nextProfileId;
            }
            render();
          }
        });
      };
    }

    var addBotFbBtns = document.querySelectorAll('[data-add-bot-fb]');
    for (var abf = 0; abf < addBotFbBtns.length; abf++) {
      addBotFbBtns[abf].onclick = function () {
        var botId = this.getAttribute('data-add-bot-fb');
        var cfg = state.modelResp.config;
        captureRoutingFormDraft(cfg);
        var profs = cfg.profiles || [];
        if (!profs.length) return;
        cfg.botRoutes = cfg.botRoutes || {};
        var defPid = (cfg.defaultRoute && cfg.defaultRoute.profileId) || profs[0].id;
        var br = cfg.botRoutes[botId];
        if (!br || !br.profileId) {
          br = { profileId: defPid, effort: (cfg.defaultRoute && cfg.defaultRoute.effort) || 'default', fallbacks: [] };
          cfg.botRoutes[botId] = br;
        }
        br.fallbacks = Array.isArray(br.fallbacks) ? br.fallbacks : [];
        if (br.fallbacks.length >= 12) {
          toast(t('每个 Bot 最多支持 12 个次选回退模型', 'Up to 12 fallback models per Bot'), 'warning');
          return;
        }
        var usedIds = {};
        usedIds[br.profileId] = true;
        for (var ui = 0; ui < br.fallbacks.length; ui++) usedIds[br.fallbacks[ui].profileId] = true;
        var nextCand = profs.find(function (p) { return !usedIds[p.id]; }) || profs[1] || profs[0];
        br.fallbacks.push({ profileId: nextCand.id, effort: 'default', order: br.fallbacks.length });
        render();
      };
    }

    var delBotFbBtns = document.querySelectorAll('[data-del-bot-fb]');
    for (var dbf = 0; dbf < delBotFbBtns.length; dbf++) {
      delBotFbBtns[dbf].onclick = function () {
        var botId = this.getAttribute('data-del-bot-fb');
        var fbIdx = Number(this.getAttribute('data-bot-fb-index'));
        var cfg = state.modelResp.config;
        captureRoutingFormDraft(cfg);
        var br = cfg.botRoutes && cfg.botRoutes[botId];
        if (br && Array.isArray(br.fallbacks)) {
          br.fallbacks.splice(fbIdx, 1);
        }
        render();
      };
    }

    var moveBotFbUpBtns = document.querySelectorAll('[data-move-bot-fb-up]');
    for (var mbu = 0; mbu < moveBotFbUpBtns.length; mbu++) {
      moveBotFbUpBtns[mbu].onclick = function () {
        var botId = this.getAttribute('data-move-bot-fb-up');
        var fbIdx = Number(this.getAttribute('data-bot-fb-index'));
        var cfg = state.modelResp.config;
        captureRoutingFormDraft(cfg);
        var br = cfg.botRoutes && cfg.botRoutes[botId];
        if (br && Array.isArray(br.fallbacks) && fbIdx > 0) {
          var tmp = br.fallbacks[fbIdx - 1];
          br.fallbacks[fbIdx - 1] = br.fallbacks[fbIdx];
          br.fallbacks[fbIdx] = tmp;
        }
        render();
      };
    }

    var moveBotFbDownBtns = document.querySelectorAll('[data-move-bot-fb-down]');
    for (var mbd = 0; mbd < moveBotFbDownBtns.length; mbd++) {
      moveBotFbDownBtns[mbd].onclick = function () {
        var botId = this.getAttribute('data-move-bot-fb-down');
        var fbIdx = Number(this.getAttribute('data-bot-fb-index'));
        var cfg = state.modelResp.config;
        captureRoutingFormDraft(cfg);
        var br = cfg.botRoutes && cfg.botRoutes[botId];
        if (br && Array.isArray(br.fallbacks) && fbIdx < br.fallbacks.length - 1) {
          var tmp = br.fallbacks[fbIdx + 1];
          br.fallbacks[fbIdx + 1] = br.fallbacks[fbIdx];
          br.fallbacks[fbIdx] = tmp;
        }
        render();
      };
    }

    var reloadBtn = document.getElementById('reloadModelsBtn');
    if (reloadBtn) reloadBtn.onclick = async function () {
      try {
        await api('/model/reload', { method: 'POST', body: '{}' });
        await loadModels();
        toast(t('已触发配置重载', 'Model reload triggered'), 'info');
        render();
      } catch (e) { toast(e.message, 'danger'); }
    };

    var heroEffortBtns = document.querySelectorAll('[data-hero-effort]');
    for (var he = 0; he < heroEffortBtns.length; he++) {
      heroEffortBtns[he].onclick = async function () {
        var ef = this.getAttribute('data-hero-effort') || 'default';
        var cfg = JSON.parse(JSON.stringify(state.modelResp.config));
        var fallbackId = cfg.profiles[0] ? cfg.profiles[0].id : '';
        cfg.defaultRoute = cfg.defaultRoute || { profileId: fallbackId, effort: ef, fallbacks: [] };
        cfg.defaultRoute.effort = ef;
        await saveCfg(cfg);
      };
    }

    var heroTestBtn = document.getElementById('testDefaultModelBtn');
    if (heroTestBtn) heroTestBtn.onclick = async function () {
      var cfg = state.modelResp && state.modelResp.config;
      var pid = cfg && cfg.defaultRoute && cfg.defaultRoute.profileId;
      if (!pid) return;
      this.disabled = true;
      try {
        state.profileTestResults[pid] = await api('/model/test', { method: 'POST', body: JSON.stringify({ profileId: pid }) });
      } catch (e) {
        state.profileTestResults[pid] = { ok: false, error: e.message };
      }
      render();
    };

    var saveRoutingHandler = async function () {
      try {
        var cfg = JSON.parse(JSON.stringify(state.modelResp.config));
        captureRoutingFormDraft(cfg);
        await saveCfg(cfg);
      } catch (e) { toast(e.message, 'danger'); }
    };
    var saveBtn = document.getElementById('saveRoutingBtn');
    if (saveBtn) saveBtn.onclick = saveRoutingHandler;
    var saveBotRoutesBtn = document.getElementById('saveBotRoutesBtn');
    if (saveBotRoutesBtn) saveBotRoutesBtn.onclick = saveRoutingHandler;
    var saveAdaptiveRoutingBtn = document.getElementById('saveAdaptiveRoutingBtn');
    if (saveAdaptiveRoutingBtn) saveAdaptiveRoutingBtn.onclick = saveRoutingHandler;

    var saveCompactionDefaultsBtn = document.getElementById('saveCompactionDefaultsBtn');
    if (saveCompactionDefaultsBtn) {
      var cdModeSel = document.getElementById('compactionDefaultsMode');
      var cdThrInp = document.getElementById('compactionDefaultsThreshold');
      var refreshCompactionDefaultsHint = function () {
        var hintEl = document.getElementById('compactionDefaultsHint');
        if (hintEl) hintEl.innerHTML = compactionDefaultsHintHtml(cdModeSel ? cdModeSel.value : 'auto', cdThrInp ? cdThrInp.value : '');
      };
      if (cdModeSel) cdModeSel.onchange = refreshCompactionDefaultsHint;
      if (cdThrInp) cdThrInp.oninput = refreshCompactionDefaultsHint;
      saveCompactionDefaultsBtn.onclick = async function () {
        var thrRaw = ((cdThrInp || {}).value || '').trim();
        var thrTok = thrRaw === '' ? null : parseTokenShorthand(thrRaw);
        if (thrTok !== null && (!thrTok || thrTok < 1024)) {
          toast(t('请输入有效的全局阈值（例如 96k、400k），或留空', 'Enter a valid global threshold (e.g. 96k, 400k) or leave it empty'), 'danger');
          return;
        }
        saveCompactionDefaultsBtn.disabled = true;
        try {
          var cdRes = await api('/model/compaction-defaults', {
            method: 'PATCH',
            body: JSON.stringify({ mode: cdModeSel ? cdModeSel.value : 'auto', thresholdTokens: thrTok })
          });
          if (cdRes.config) state.modelResp = Object.assign({}, state.modelResp, { config: cdRes.config, pricingCatalogMeta: cdRes.pricingCatalogMeta || cdRes.meta });
          if (cdRes.syncedCatalogs) state.syncedCatalogs = cdRes.syncedCatalogs;
          toast(t('压缩默认设置已保存', 'Compaction defaults saved'), 'success');
          render();
        } catch (err) {
          toast((err && err.message) || t('保存失败', 'Save failed'), 'danger');
        } finally {
          saveCompactionDefaultsBtn.disabled = false;
        }
      };
    }

    var loadPromptDetail = async function (role) {
      try {
        state.promptEditorRole = role;
        state.promptEditorDetail = await api('/prompts/' + encodeURIComponent(role) + '?includePresets=1');
        state.promptEditorDraft = state.promptEditorDetail.content || '';
        render();
      } catch (e) {
        toast(e.message, 'danger');
      }
    };
    var promptLocaleSelect = document.getElementById('promptLocaleSelect');
    if (promptLocaleSelect) promptLocaleSelect.onchange = async function () {
      var nextLocale = this.value === 'zh' ? 'zh' : 'en';
      try {
        state.promptsResp = await api('/prompts/locale', {
          method: 'PUT',
          body: JSON.stringify({ locale: nextLocale })
        });
        toast(t('已切换系统基础提示词预设：', 'Updated base system prompt locale: ') + nextLocale, 'success');
        if (state.promptEditorOpen) {
          await loadPromptDetail(state.promptEditorRole || 'parent');
        } else {
          render();
        }
      } catch (e) {
        toast(e.message, 'danger');
      }
    };
    var togglePromptBtn = document.getElementById('togglePromptEditorBtn');
    if (togglePromptBtn) togglePromptBtn.onclick = async function () {
      state.promptEditorOpen = !state.promptEditorOpen;
      if (state.promptEditorOpen && !state.promptEditorDetail) {
        await loadPromptDetail(state.promptEditorRole || 'parent');
      } else {
        render();
      }
    };
    var promptRoleSelect = document.getElementById('promptRoleSelect');
    if (promptRoleSelect) promptRoleSelect.onchange = async function () {
      await loadPromptDetail(this.value || 'parent');
    };
    var promptTextarea = document.getElementById('promptEditorTextarea');
    if (promptTextarea) promptTextarea.oninput = function () {
      state.promptEditorDraft = this.value;
    };
    var applyPreset = function (presetKey) {
      var detail = state.promptEditorDetail;
      if (!detail || !detail.presets || !detail.presets[presetKey]) return;
      state.promptEditorDraft = detail.presets[presetKey];
      render();
    };
    var applyZhBtn = document.getElementById('applyZhPresetBtn');
    if (applyZhBtn) applyZhBtn.onclick = function () { applyPreset('zh'); };
    var applyEnBtn = document.getElementById('applyEnPresetBtn');
    if (applyEnBtn) applyEnBtn.onclick = function () { applyPreset('en'); };
    var savePromptBtn = document.getElementById('savePromptOverrideBtn');
    if (savePromptBtn) savePromptBtn.onclick = async function () {
      var role = state.promptEditorRole || 'parent';
      var detail = state.promptEditorDetail || {};
      var ta = document.getElementById('promptEditorTextarea');
      var content = ta ? ta.value : (state.promptEditorDraft || '');
      try {
        var saved = await api('/prompts/' + encodeURIComponent(role), {
          method: 'PUT',
          body: JSON.stringify({
            expectedRevision: detail.revision || 0,
            content: content
          })
        });
        state.promptEditorDetail = Object.assign({}, detail, saved);
        state.promptEditorDraft = saved.content || content;
        state.promptsResp = await api('/prompts');
        toast(t('已保存系统提示词覆盖', 'Saved system prompt override'), 'success');
        render();
      } catch (e) {
        toast(e.message, 'danger');
      }
    };
    var restorePrevBtn = document.getElementById('restorePrevPromptBtn');
    if (restorePrevBtn) restorePrevBtn.onclick = async function () {
      var role = state.promptEditorRole || 'parent';
      var detail = state.promptEditorDetail || {};
      try {
        var saved = await api('/prompts/' + encodeURIComponent(role), {
          method: 'PUT',
          body: JSON.stringify({
            expectedRevision: detail.revision || 0,
            restore: 'previous'
          })
        });
        state.promptEditorDetail = Object.assign({}, detail, saved);
        state.promptEditorDraft = saved.content || '';
        state.promptsResp = await api('/prompts');
        toast(t('已回滚至上一版本', 'Restored previous revision'), 'success');
        render();
      } catch (e) {
        toast(e.message, 'danger');
      }
    };
    var restoreOrigBtn = document.getElementById('restoreOrigPromptBtn');
    if (restoreOrigBtn) restoreOrigBtn.onclick = async function () {
      var role = state.promptEditorRole || 'parent';
      var detail = state.promptEditorDetail || {};
      try {
        var saved = await api('/prompts/' + encodeURIComponent(role), {
          method: 'PUT',
          body: JSON.stringify({
            expectedRevision: detail.revision || 0,
            restore: 'original'
          })
        });
        state.promptEditorDetail = Object.assign({}, detail, saved);
        state.promptEditorDraft = saved.content || '';
        state.promptsResp = await api('/prompts');
        toast(t('已恢复官方默认提示词', 'Restored default system prompt'), 'success');
        render();
      } catch (e) {
        toast(e.message, 'danger');
      }
    };

    var addFbBtn = document.getElementById('addFallbackBtn');
    if (addFbBtn) addFbBtn.onclick = function () {
      var cfg = state.modelResp.config;
      captureRoutingFormDraft(cfg);
      cfg.defaultRoute = cfg.defaultRoute || { profileId: cfg.profiles[0].id, effort: 'default', fallbacks: [] };
      cfg.defaultRoute.fallbacks = cfg.defaultRoute.fallbacks || [];
      if (cfg.defaultRoute.fallbacks.length >= 12) {
        toast(t('最多支持 12 个备用模型', 'Up to 12 fallback models'), 'warning');
        return;
      }
      var fallbackCandidate = cfg.profiles[1] || cfg.profiles[0];
      cfg.defaultRoute.fallbacks.push({ profileId: fallbackCandidate.id, effort: 'default' });
      render();
    };

    var delFbs = document.querySelectorAll('[data-del-fb]');
    for (var f = 0; f < delFbs.length; f++) {
      delFbs[f].onclick = function () {
        var idx = Number(this.getAttribute('data-del-fb'));
        var cfg = state.modelResp.config;
        captureRoutingFormDraft(cfg);
        cfg.defaultRoute.fallbacks.splice(idx, 1);
        render();
      };
    }

    var addProvBtn = document.getElementById('addProviderBtn');
    if (addProvBtn) addProvBtn.onclick = function () { openProviderModal(null); };

    bindConnectedProviderCardEvents(saveCfg);

    var logBtn = document.getElementById('toggleRoutingLogBtn');
    if (logBtn) logBtn.onclick = async function () {
      captureRoutingFormDraft(state.modelResp.config);
      state.routingLogOpen = !state.routingLogOpen;
      if (state.routingLogOpen) {
        var lr = await api('/model/routing-log').catch(function () { return { entries: [] }; });
        state.routingLog = lr.entries || [];
      }
      render();
    };

    var qcBtns = document.querySelectorAll('[data-quick-connect-preset]');
    for (var q = 0; q < qcBtns.length; q++) {
      qcBtns[q].onclick = function () {
        var pid = this.getAttribute('data-quick-connect-preset');
        var preset = (state.modelPresets || []).find(function (p) { return p.id === pid; });
        if (preset) openQuickConnectModal(preset);
      };
    }

    var oauthStartBtns = document.querySelectorAll('[data-oauth-start]');
    for (var oa = 0; oa < oauthStartBtns.length; oa++) {
      oauthStartBtns[oa].onclick = function () {
        var opid = this.getAttribute('data-oauth-start');
        var tpl = (state.subscriptionCatalog || []).find(function (x) { return x.oauthProviderId === opid; })
          || (state.oauthCatalog || []).find(function (x) { return x.oauthProviderId === opid; });
        if (tpl) openOAuthOnboardingModal(tpl);
      };
    }

    var openProvPluginsBtns = document.querySelectorAll('[data-open-provider-plugins]');
    for (var opp = 0; opp < openProvPluginsBtns.length; opp++) {
      openProvPluginsBtns[opp].onclick = function () {
        state.modelsSubTab = 'plugins';
        render();
      };
    }

    var provCatBtns = document.querySelectorAll('[data-prov-cat]');
    for (var pcb = 0; pcb < provCatBtns.length; pcb++) {
      provCatBtns[pcb].onclick = function () {
        state.commonProvCat = this.getAttribute('data-prov-cat') || 'all';
        render();
      };
    }

    var commonProvSearchEl = document.getElementById('commonProvSearchInput');
    if (commonProvSearchEl) {
      var cpComposing = false;
      var applyCommonProvSearch = function (el) {
        if (!el) return;
        var pos = typeof el.selectionStart === 'number' ? el.selectionStart : null;
        state.commonProvSearch = el.value;
        render();
        var nextEl = document.getElementById('commonProvSearchInput');
        if (nextEl) {
          try {
            nextEl.focus();
            if (pos !== null) nextEl.setSelectionRange(pos, pos);
          } catch (e) {}
        }
      };
      commonProvSearchEl.addEventListener('compositionstart', function () { cpComposing = true; });
      commonProvSearchEl.addEventListener('compositionend', function () {
        cpComposing = false;
        if (state._commonProvSearchTimer) {
          clearTimeout(state._commonProvSearchTimer);
          state._commonProvSearchTimer = null;
        }
        applyCommonProvSearch(commonProvSearchEl);
      });
      commonProvSearchEl.oninput = function () {
        if (cpComposing) return;
        if (state._commonProvSearchTimer) clearTimeout(state._commonProvSearchTimer);
        state._commonProvSearchTimer = setTimeout(function () {
          state._commonProvSearchTimer = null;
          applyCommonProvSearch(commonProvSearchEl);
        }, 120);
      };
    }

    var quickProvBtns = document.querySelectorAll('[data-quick-provider]');
    for (var qpb = 0; qpb < quickProvBtns.length; qpb++) {
      quickProvBtns[qpb].onclick = function () {
        var pid = this.getAttribute('data-quick-provider');
        var preset = findCommonOrPluginPreset(pid);
        if (!preset) return;
        var variants = providerPresetVariants(preset);
        if (variants.length > 1 && !preset.variantOf) openPresetVariants(variants);
        else openPresetConnection(preset);
      };
    }

    var instPluginBtns = document.querySelectorAll('[data-install-prov-plugin]');
    for (var ipb = 0; ipb < instPluginBtns.length; ipb++) {
      instPluginBtns[ipb].onclick = async function () {
        var pluginId = this.getAttribute('data-install-prov-plugin');
        this.disabled = true;
        try {
          await api('/model/provider-plugins/install', {
            method: 'POST',
            body: JSON.stringify({ pluginId: pluginId })
          });
          toast(t('插件已安装', 'Provider plugin installed'), 'success');
          await loadModels();
          render();
        } catch (err) { toast(err.message || t('安装失败', 'Install failed'), 'danger'); }
        finally { this.disabled = false; }
      };
    }

    var togglePluginSwitches = document.querySelectorAll('[data-toggle-prov-plugin]');
    for (var tps = 0; tps < togglePluginSwitches.length; tps++) {
      togglePluginSwitches[tps].onchange = async function () {
        var pluginId = this.getAttribute('data-toggle-prov-plugin');
        try {
          await api('/model/provider-plugins/' + encodeURIComponent(pluginId) + '/toggle', {
            method: 'POST',
            body: JSON.stringify({ enabled: Boolean(this.checked) })
          });
          await loadModels();
          toast(this.checked ? t('插件已启用', 'Plugin enabled') : t('插件已停用', 'Plugin disabled'), 'info');
          render();
        } catch (err) { toast(err.message, 'danger'); }
      };
    }

    var delPluginBtns = document.querySelectorAll('[data-del-prov-plugin]');
    for (var dpb = 0; dpb < delPluginBtns.length; dpb++) {
      delPluginBtns[dpb].onclick = function () {
        var pluginId = this.getAttribute('data-del-prov-plugin');
        confirmModal({
          title: t('卸载提供商插件', 'Uninstall Provider Plugin'),
          message: t('确定卸载插件「' + pluginId + '」吗？已创建的模型服务商不会被自动删除。', 'Uninstall plugin "' + pluginId + '"? Existing providers will be preserved.'),
          confirmLabel: t('卸载', 'Uninstall'),
          cancelLabel: t('取消', 'Cancel'),
          danger: true,
          onConfirm: async function () {
            try {
              await api('/model/provider-plugins/' + encodeURIComponent(pluginId), { method: 'DELETE' });
              toast(t('插件已卸载', 'Plugin uninstalled'), 'info');
              await loadModels();
              render();
            } catch (err) { toast(err.message, 'danger'); }
          }
        });
      };
    }

    var addCustomPluginBtn = document.getElementById('addCustomProvPluginBtn');
    if (addCustomPluginBtn) {
      addCustomPluginBtn.onclick = function () { openCustomProviderPluginModal(); };
    }

    var installMagpiePkg = async function (pkgSpec, btnEl) {
      var trimmed = String(pkgSpec || '').trim();
      if (!trimmed) {
        toast(t('请输入 npm 包名', 'Please enter an npm package name'), 'warning');
        return;
      }
      if (btnEl) btnEl.disabled = true;
      try {
        toast(t('正在下载并加载 Magpie 插件: ', 'Installing Magpie plugin: ') + trimmed, 'info');
        await api('/model/magpie-plugins/install', {
          method: 'POST',
          body: JSON.stringify({ package: trimmed })
        });
        toast(t('Magpie 插件已安装并加载', 'Magpie plugin installed'), 'success');
        await loadModels();
        render();
      } catch (err) {
        toast((err && err.message) || t('Magpie 插件安装失败', 'Magpie plugin install failed'), 'danger');
      } finally {
        if (btnEl) btnEl.disabled = false;
      }
    };

    var instMagpieBtn = document.getElementById('installMagpiePkgBtn');
    if (instMagpieBtn) {
      instMagpieBtn.onclick = function () {
        var inp = document.getElementById('magpiePkgSpecInput');
        installMagpiePkg(inp ? inp.value : '', instMagpieBtn);
      };
    }

    var magpieSpecInput = document.getElementById('magpiePkgSpecInput');
    if (magpieSpecInput) {
      magpieSpecInput.onkeydown = function (ev) {
        if (ev.key === 'Enter') {
          ev.preventDefault();
          installMagpiePkg(magpieSpecInput.value, instMagpieBtn);
        }
      };
    }

    var instMagpieMktBtns = document.querySelectorAll('[data-install-magpie-pkg]');
    for (var imb = 0; imb < instMagpieMktBtns.length; imb++) {
      instMagpieMktBtns[imb].onclick = function () {
        installMagpiePkg(this.getAttribute('data-install-magpie-pkg'), this);
      };
    }

    var toggleMagpieSwitches = document.querySelectorAll('[data-toggle-magpie-plugin]');
    for (var tms = 0; tms < toggleMagpieSwitches.length; tms++) {
      toggleMagpieSwitches[tms].onchange = async function () {
        var pkgName = this.getAttribute('data-toggle-magpie-plugin');
        try {
          await api('/model/magpie-plugins/toggle', {
            method: 'POST',
            body: JSON.stringify({ package: pkgName, enabled: Boolean(this.checked) })
          });
          await loadModels();
          toast(this.checked ? t('Magpie 插件已启用', 'Magpie plugin enabled') : t('Magpie 插件已停用', 'Magpie plugin disabled'), 'info');
          render();
        } catch (err) {
          toast((err && err.message) || t('操作失败', 'Action failed'), 'danger');
        }
      };
    }

    var delMagpieBtns = document.querySelectorAll('[data-del-magpie-plugin]');
    for (var dmb = 0; dmb < delMagpieBtns.length; dmb++) {
      delMagpieBtns[dmb].onclick = function () {
        var pkgName = this.getAttribute('data-del-magpie-plugin');
        confirmModal({
          title: t('卸载 Magpie 插件', 'Uninstall Magpie Plugin'),
          message: t('确定卸载插件「' + pkgName + '」吗？已保存的账号会话不会被强制清除。', 'Uninstall Magpie plugin "' + pkgName + '"? Existing saved accounts are kept until removed.'),
          confirmLabel: t('卸载', 'Uninstall'),
          cancelLabel: t('取消', 'Cancel'),
          danger: true,
          onConfirm: async function () {
            try {
              await api('/model/magpie-plugins/uninstall', {
                method: 'POST',
                body: JSON.stringify({ package: pkgName })
              });
              toast(t('Magpie 插件已卸载', 'Magpie plugin uninstalled'), 'info');
              await loadModels();
              render();
            } catch (err) {
              toast((err && err.message) || t('卸载失败', 'Uninstall failed'), 'danger');
            }
          }
        });
      };
    }

    var refreshMagpieBtn = document.getElementById('refreshMagpieMarketBtn');
    if (refreshMagpieBtn) {
      refreshMagpieBtn.onclick = async function () {
        refreshMagpieBtn.disabled = true;
        try {
          var res = await api('/model/magpie-plugins?refresh=1');
          state.magpieInstalledPlugins = res.installed || [];
          state.magpieMarketplace = res.marketplace || [];
          toast(t('已刷新 Magpie 官方插件市场', 'Refreshed Magpie marketplace'), 'success');
          render();
        } catch (err) {
          toast((err && err.message) || t('刷新失败', 'Refresh failed'), 'danger');
        } finally {
          refreshMagpieBtn.disabled = false;
        }
      };
    }

    var magpieAuthBtns = document.querySelectorAll('[data-magpie-auth-start]');
    for (var mab = 0; mab < magpieAuthBtns.length; mab++) {
      magpieAuthBtns[mab].onclick = function () {
        var mpProvId = this.getAttribute('data-magpie-auth-start');
        var mpName = this.getAttribute('data-magpie-auth-name') || mpProvId;
        if (mpProvId) openMagpiePluginAuthModal(mpProvId, mpName);
      };
    }

    var togglePolBtns = document.querySelectorAll('[data-toggle-quota-policy]');
    for (var tpb = 0; tpb < togglePolBtns.length; tpb++) {
      togglePolBtns[tpb].onclick = function () {
        var aid = this.getAttribute('data-toggle-quota-policy');
        state.oauthPolicyExpanded = state.oauthPolicyExpanded || {};
        state.oauthPolicyExpanded[aid] = !state.oauthPolicyExpanded[aid];
        render();
      };
    }

    var oauthRefreshAllBtn = document.getElementById('oauthRefreshAllBtn');
    if (oauthRefreshAllBtn) {
      oauthRefreshAllBtn.onclick = async function () {
        oauthRefreshAllBtn.disabled = true;
        try {
          var res = await api('/model/oauth/refresh-all', { method: 'POST', body: '{}' });
          toast(
            t('已刷新 ', 'Refreshed ') + (res.refreshed || 0) + (res.failed ? (', ' + t('失败 ', 'failed ') + res.failed) : ''),
            res.failed && !res.refreshed ? 'danger' : 'success'
          );
          await loadModels();
          render();
        } catch (err) {
          toast(err.message || t('批量刷新失败', 'Refresh all failed'), 'danger');
        } finally {
          oauthRefreshAllBtn.disabled = false;
        }
      };
    }

    var oauthRefBtns = document.querySelectorAll('[data-oauth-refresh]');
    for (var orf = 0; orf < oauthRefBtns.length; orf++) {
      oauthRefBtns[orf].onclick = async function () {
        var aid = this.getAttribute('data-oauth-refresh');
        try {
          await api('/model/oauth/accounts/' + encodeURIComponent(aid) + '/refresh', { method: 'POST', body: '{}' });
          toast(t('OAuth 令牌已刷新', 'OAuth token refreshed'), 'success');
          await loadModels();
          render();
        } catch (err) { toast(err.message, 'danger'); }
      };
    }

    var oauthDiscBtns = document.querySelectorAll('[data-oauth-disconnect]');
    for (var odc = 0; odc < oauthDiscBtns.length; odc++) {
      oauthDiscBtns[odc].onclick = function () {
        var aid = this.getAttribute('data-oauth-disconnect');
        confirmModal({
          title: t('断开 OAuth 账号', 'Disconnect OAuth Account'),
          message: t('确定断开该 OAuth 授权账号吗？断开后相关模型将无法调用直到重新授权。', 'Disconnect this OAuth account? Associated models will fail until re-authorized.'),
          confirmLabel: t('断开', 'Disconnect'),
          cancelLabel: t('取消', 'Cancel'),
          danger: true,
          onConfirm: async function () {
            try {
              await api('/model/oauth/accounts/' + encodeURIComponent(aid), { method: 'DELETE' });
              toast(t('OAuth 账号已断开', 'OAuth account disconnected'), 'info');
              await loadModels();
              render();
            } catch (err) { toast(err.message, 'danger'); }
          }
        });
      };
    }

    var quotaRefBtns = document.querySelectorAll('[data-oauth-quota-refresh]');
    for (var qrb = 0; qrb < quotaRefBtns.length; qrb++) {
      quotaRefBtns[qrb].onclick = async function () {
        var aid = this.getAttribute('data-oauth-quota-refresh');
        var range = (state.oauthCardRange && state.oauthCardRange[aid]) || 'cycle';
        this.disabled = true;
        try {
          var res = await api('/model/oauth/accounts/' + encodeURIComponent(aid) + '/quota?range=' + encodeURIComponent(range), { method: 'POST', body: '{}' });
          if (res.card) {
            state.oauthQuotas = (state.oauthQuotas || []).map(function (c) { return c.accountId === aid ? res.card : c; });
          }
          toast(t('额度已刷新', 'Quota refreshed'), 'success');
          render();
        } catch (err) { toast(err.message, 'danger'); }
        finally { this.disabled = false; }
      };
    }

    var quotaCollapseBtns = document.querySelectorAll('[data-oauth-collapse]');
    for (var qcb = 0; qcb < quotaCollapseBtns.length; qcb++) {
      quotaCollapseBtns[qcb].onclick = function () {
        var aid = this.getAttribute('data-oauth-collapse');
        state.oauthCardCollapsed = state.oauthCardCollapsed || {};
        state.oauthCardCollapsed[aid] = !state.oauthCardCollapsed[aid];
        render();
      };
    }

    var quotaRangeEls = document.querySelectorAll('[data-quota-range]');
    for (var qre = 0; qre < quotaRangeEls.length; qre++) {
      quotaRangeEls[qre].onchange = async function () {
        var aid = this.getAttribute('data-quota-range');
        var val = this.value || 'cycle';
        state.oauthCardRange = state.oauthCardRange || {};
        state.oauthCardRange[aid] = val;
        try {
          var qr = await api('/model/oauth/quotas?range=' + encodeURIComponent(val));
          if (qr.cards) state.oauthQuotas = qr.cards;
          render();
        } catch (err) { toast(err.message, 'danger'); }
      };
    }

    var policySwitches = document.querySelectorAll('[data-oauth-policy]');
    for (var psw = 0; psw < policySwitches.length; psw++) {
      policySwitches[psw].onchange = async function () {
        var aid = this.getAttribute('data-oauth-policy');
        var key = this.getAttribute('data-policy-key');
        var patch = {};
        patch[key] = Boolean(this.checked);
        try {
          await api('/model/oauth/accounts/' + encodeURIComponent(aid) + '/policy', {
            method: 'PUT',
            body: JSON.stringify(patch)
          });
          state.oauthQuotas = (state.oauthQuotas || []).map(function (c) {
            if (c.accountId === aid) {
              c.policy = Object.assign({}, c.policy || {}, patch);
            }
            return c;
          });
          toast(t('策略已保存', 'Policy saved'), 'success');
        } catch (err) { toast(err.message, 'danger'); }
      };
    }

    var activateBtns = document.querySelectorAll('[data-oauth-activate]');
    for (var ab = 0; ab < activateBtns.length; ab++) {
      activateBtns[ab].onclick = async function () {
        var aid = this.getAttribute('data-oauth-activate');
        try {
          await api('/model/oauth/accounts/' + encodeURIComponent(aid) + '/activate', { method: 'POST', body: '{}' });
          toast(t('已切换当前使用账号', 'Switched active account'), 'success');
          await loadModels();
          render();
        } catch (err) { toast(err.message, 'danger'); }
      };
    }

    var exportBtns = document.querySelectorAll('[data-oauth-export]');
    for (var exb = 0; exb < exportBtns.length; exb++) {
      exportBtns[exb].onclick = function () {
        var aid = this.getAttribute('data-oauth-export');
        window.open('/admin/api/model/oauth/accounts/' + encodeURIComponent(aid) + '/export?download=1', '_blank', 'noopener');
      };
    }

    var triggerImportFile = function () {
      var fi = document.createElement('input');
      fi.type = 'file';
      fi.accept = '.json,application/json';
      fi.onchange = async function () {
        var file = fi.files && fi.files[0];
        if (!file) return;
        try {
          var text = await file.text();
          var parsed = JSON.parse(text);
          var res = await api('/model/oauth/accounts/import', { method: 'POST', body: JSON.stringify(parsed) });
          toast(t('账号导入成功，已同步模型数: ', 'Account imported, synced models: ') + (res.syncedModelsCount || 0), 'success');
          await loadModels();
          render();
        } catch (err) { toast(err.message || t('导入失败', 'Import failed'), 'danger'); }
      };
      fi.click();
    };
    var impGlobal = document.getElementById('oauthImportGlobalBtn');
    if (impGlobal) impGlobal.onclick = triggerImportFile;
    var impForBtns = document.querySelectorAll('[data-oauth-import-for]');
    for (var ifb = 0; ifb < impForBtns.length; ifb++) {
      impForBtns[ifb].onclick = triggerImportFile;
    }

    var remoteBtns = document.querySelectorAll('[data-oauth-remote]');
    for (var rmb = 0; rmb < remoteBtns.length; rmb++) {
      remoteBtns[rmb].onclick = function () {
        var opid = this.getAttribute('data-oauth-remote');
        var tpl = (state.oauthCatalog || []).find(function (x) { return x.oauthProviderId === opid; });
        if (tpl) openOAuthOnboardingModal(tpl);
      };
    }
  }

`;
