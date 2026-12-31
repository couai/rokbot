export const ADMIN_UI_CAP_MODELS_PAGE_JS = `
  function openProviderDetailModal(providerId) {
    var cfg = state.modelResp && state.modelResp.config;
    if (!cfg) return;
    var p = (cfg.providers || []).find(function (x) { return x.id === providerId; });
    if (!p) return;
    state.activeProviderDetailId = providerId;
    var defRoute = cfg.defaultRoute || { profileId: '', effort: 'default', fallbacks: [] };
    var bKey = resolveModelBrandKey(p.name, p.baseUrl, p.oauthProviderId || '');
    var customSvg = findPluginCustomSvg(p.id, p.oauthProviderId || '');
    var siteUrl = resolveProviderWebsite(p);
    var siteHost = '';
    if (siteUrl) {
      try { siteHost = new URL(siteUrl).hostname.replace(/^www\\./, ''); } catch (e) {}
    }
    var titleHtml =
      '<div class="row" style="gap:9px;align-items:center;flex:1;min-width:0;flex-wrap:nowrap">' +
      renderProviderIcon(p.iconKey || bKey, 20, p.iconDataUrl || customSvg) +
      '<strong style="font-size:15.5px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(p.name) + '</strong>' +
      '<span class="spacer"></span>' +
      (siteUrl ? '<a class="mq-ext-link" href="' + esc(siteUrl) + '" target="_blank" rel="noopener" style="flex-shrink:0">' + esc(siteHost || t('官网', 'Site')) + ' &#8599;</a>' : '') +
      switchHtml('pdmEnabledSwitch', p.enabled !== false, 'title="' + esc(t('启用/停用该服务商', 'Enable/disable provider')) + '"') +
      '</div>';

    var body =
      '<div id="providerDetailModalContent">' +
      renderSingleProviderDetailHtml(p, cfg, defRoute) +
      '</div>' +
      '<div class="row" style="justify-content:space-between;margin-top:14px;padding-top:12px;border-top:1px solid var(--border-subtle);flex-wrap:wrap;gap:8px">' +
      '<div class="row" style="gap:10px">' +
      ((cfg.providers || []).length > 1 ? '<button type="button" class="btn btn-ghost btn-xs" style="color:var(--danger)" id="pdmDeleteBtn">' + esc(t('移除', 'Remove')) + '</button>' : '') +
      '<button type="button" class="btn btn-ghost btn-xs" id="pdmAddAnotherBtn">' + esc(t('再添加一个 ' + p.name, 'Add another ' + p.name)) + '</button>' +
      '<button type="button" class="btn btn-ghost btn-xs" id="pdmDuplicateBtn">' + esc(t('复制', 'Duplicate')) + '</button>' +
      '</div>' +
      '<div class="row" style="gap:8px">' +
      '<button type="button" class="btn btn-secondary btn-sm" id="pdmCloseBtn">' + esc(t('关闭', 'Close')) + '</button>' +
      '<button type="button" class="btn btn-sm" id="pdmSaveAdvBtn">' + esc(t('保存', 'Save')) + '</button>' +
      '</div>' +
      '</div>';

    openModal(p.name, body, function (close) {
      var origClose = close;
      var wrappedClose = function () {
        state.activeProviderDetailId = null;
        origClose();
      };
      var closeBtn = document.getElementById('modalCloseBtn');
      if (closeBtn) closeBtn.onclick = wrappedClose;
      var backdrop = document.getElementById('modalBackdrop');
      bindModalBackdropClose(backdrop, wrappedClose);
      var pdmClose = document.getElementById('pdmCloseBtn');
      if (pdmClose) pdmClose.onclick = wrappedClose;
      var pdmSaveAdv = document.getElementById('pdmSaveAdvBtn');
      if (pdmSaveAdv) pdmSaveAdv.onclick = async function () {
        var nextCfg = JSON.parse(JSON.stringify(state.modelResp.config));
        var target = (nextCfg.providers || []).find(function (x) { return x.id === providerId; });
        if (!target) return;
        var enEl = document.getElementById('pdmEnabledSwitch');
        if (enEl) target.enabled = Boolean(enEl.checked);
        var nmEl = document.getElementById('pdmProvName');
        if (nmEl && nmEl.value.trim()) target.name = nmEl.value.trim();
        var fbEl = document.getElementById('pdmFallbackProfile');
        if (fbEl) target.fallbackProfileId = fbEl.value.trim() || '';
        var ovrEl = document.getElementById('pdmOnlyViaRouting');
        if (ovrEl) target.onlyViaRouting = Boolean(ovrEl.checked);
        var fmlEl = document.getElementById('pdmFetchModelsList');
        if (fmlEl) target.fetchModelsList = Boolean(fmlEl.checked);
        var seEl = document.getElementById('pdmStreamEnabled');
        if (seEl) target.streamEnabled = Boolean(seEl.checked);
        var ehEl = document.getElementById('pdmErrorHandling');
        if (ehEl) target.errorHandling = ehEl.value === 'passthrough' ? 'passthrough' : 'host';
        var curEl = document.getElementById('pdmBillingCurrency');
        if (curEl) target.billingCurrency = curEl.value === 'CNY' ? 'CNY' : 'USD';
        var ctxEl = document.getElementById('pdmCtxInput');
        if (ctxEl) {
          var ctxSpec = parsePerModelTokenSpec(ctxEl.value);
          target.defaultContextWindowTokens = ctxSpec.defaultVal || 0;
          target.modelContextWindows = Object.keys(ctxSpec.perModel).length > 0 ? ctxSpec.perModel : null;
          if (Object.keys(ctxSpec.perModel).length > 0 && Array.isArray(nextCfg.profiles)) {
            nextCfg.profiles = nextCfg.profiles.map(function (pr) {
              if (pr.providerId !== providerId) return pr;
              var overrideCtx = ctxSpec.perModel[pr.model];
              if (!overrideCtx || !(overrideCtx > 0)) return pr;
              var nextSum = pr.summaryThresholdTokens && pr.summaryThresholdTokens < overrideCtx
                ? pr.summaryThresholdTokens
                : Math.round(overrideCtx * 0.75);
              return Object.assign({}, pr, { contextWindowTokens: overrideCtx, summaryThresholdTokens: nextSum });
            });
          }
        }
        var moEl = document.getElementById('pdmMaxOutInput');
        if (moEl) {
          var moSpec = parseMaxOutputSpec(moEl.value);
          target.defaultMaxOutputTokens = moSpec.defaultMax || 0;
          target.modelMaxOutputTokens = Object.keys(moSpec.perModel).length > 0 ? moSpec.perModel : null;
        }
        var miEl = document.getElementById('pdmMaxImgInput');
        if (miEl) {
          var miSpec = parsePerModelIntSpec(miEl.value);
          target.defaultMaxImagesPerRequest = miSpec.defaultVal || 0;
          target.modelMaxImagesPerRequest = Object.keys(miSpec.perModel).length > 0 ? miSpec.perModel : null;
        }
        var stEl = document.getElementById('pdmSummaryThreshInput');
        if (stEl) {
          var stSpec = parsePerModelTokenSpec(stEl.value);
          target.defaultSummaryThresholdTokens = stSpec.defaultVal || 0;
          target.modelSummaryThresholds = Object.keys(stSpec.perModel).length > 0 ? stSpec.perModel : null;
        }
        var hdrEl = document.getElementById('pdmAdvHeaders');
        if (hdrEl) {
          var parsedHdrs = parseProviderHeadersText(hdrEl.value);
          target.headers = Object.keys(parsedHdrs).length > 0 ? parsedHdrs : null;
        }
        var tmoEl = document.getElementById('pdmAdvTimeoutSec');
        if (tmoEl) {
          var tSec = Number(tmoEl.value || 0);
          target.timeoutMs = tSec > 0 ? Math.round(tSec * 1000) : 0;
        }
        var webEl = document.getElementById('pdmAdvWebsiteUrl');
        if (webEl && webEl.value.trim()) target.websiteUrl = webEl.value.trim();
        var epMap = {
          openai: 'pdmEpOpenai',
          'openai-responses': 'pdmEpResponses',
          anthropic: 'pdmEpAnthropic',
          decision: 'pdmEpDecision',
          image: 'pdmEpImage',
          video: 'pdmEpVideo',
          stt: 'pdmEpStt',
          tts: 'pdmEpTts'
        };
        if (document.getElementById('pdmEpOpenai')) {
          var nextEps = {};
          Object.keys(epMap).forEach(function (ek) {
            var inp = document.getElementById(epMap[ek]);
            if (inp && inp.value.trim()) nextEps[ek] = inp.value.trim();
          });
          target.extraEndpoints = Object.keys(nextEps).length > 0 ? nextEps : null;
        }
        try {
          var prevCatalogs = state.syncedCatalogs;
          var saveRes = await api('/model?omitCatalog=1', { method: 'PUT', body: JSON.stringify(nextCfg) });
          if (saveRes && !saveRes.syncedCatalogs && prevCatalogs) saveRes.syncedCatalogs = prevCatalogs;
          state.modelResp = saveRes;
          if (saveRes && saveRes.syncedCatalogs) state.syncedCatalogs = saveRes.syncedCatalogs;
          toast(t('服务商设置已保存', 'Provider settings saved'), 'success');
          refreshProviderDetailModal(providerId, saveCfg);
        } catch (err) {
          toast((err && err.message) || t('保存失败', 'Save failed'), 'danger');
        }
      };
      var pdmEdit = document.getElementById('pdmEditBtn');
      if (pdmEdit) pdmEdit.onclick = function () {
        var latestProv = (state.modelResp && state.modelResp.config && state.modelResp.config.providers || []).find(function (x) { return x.id === providerId; });
        openProviderModal(latestProv || p);
      };
      var pdmAddAnother = document.getElementById('pdmAddAnotherBtn');
      if (pdmAddAnother) pdmAddAnother.onclick = function () {
        var matchedPreset = findCommonOrPluginPreset(isUiOpenRouterProvider(p) ? 'openrouter-free' : p.id.replace(/^prov-/, ''));
        if (matchedPreset) {
          openQuickConnectModal(Object.assign({}, matchedPreset, { id: matchedPreset.id }));
        } else {
          openProviderModal(null);
        }
      };
      var pdmDup = document.getElementById('pdmDuplicateBtn');
      if (pdmDup) pdmDup.onclick = async function () {
        var nextCfg = JSON.parse(JSON.stringify(state.modelResp.config));
        var src = (nextCfg.providers || []).find(function (x) { return x.id === providerId; });
        if (!src) return;
        var newId = src.id + '-copy-' + Date.now().toString(36).slice(-4);
        var cloned = Object.assign({}, src, { id: newId, name: src.name + ' (Copy)' });
        delete cloned.apiKeys;
        nextCfg.providers.push(cloned);
        var srcProfs = (nextCfg.profiles || []).filter(function (pr) { return pr.providerId === providerId; }).slice(0, 4);
        srcProfs.forEach(function (pr, idx) {
          nextCfg.profiles.push(Object.assign({}, pr, { id: 'prof-' + newId + '-' + idx, providerId: newId, name: cloned.name + ' · ' + pr.model }));
        });
        try {
          var prevCatalogs = state.syncedCatalogs;
          var dupRes = await api('/model?omitCatalog=1', { method: 'PUT', body: JSON.stringify(nextCfg) });
          if (dupRes && !dupRes.syncedCatalogs && prevCatalogs) dupRes.syncedCatalogs = prevCatalogs;
          state.modelResp = dupRes;
          if (dupRes && dupRes.syncedCatalogs) state.syncedCatalogs = dupRes.syncedCatalogs;
          toast(t('已复制服务商: ', 'Duplicated: ') + cloned.name, 'success');
          openProviderDetailModal(newId);
        } catch (err) { toast((err && err.message) || t('复制失败', 'Duplicate failed'), 'danger'); }
      };
      var pdmDel = document.getElementById('pdmDeleteBtn');
      if (pdmDel) pdmDel.onclick = function () {
        confirmModal({
          title: t('删除模型服务商', 'Delete Provider'),
          message: t('确定删除服务商「' + (p.name || providerId) + '」及其下所有模型档案吗？', 'Delete provider "' + (p.name || providerId) + '" and all of its model profiles?'),
          confirmLabel: t('删除', 'Delete'),
          cancelLabel: t('取消', 'Cancel'),
          danger: true,
          onConfirm: async function () {
            var nextCfg = JSON.parse(JSON.stringify(state.modelResp.config));
            nextCfg.providers = nextCfg.providers.filter(function (x) { return x.id !== providerId; });
            nextCfg.profiles = nextCfg.profiles.filter(function (pr) { return pr.providerId !== providerId; });
            if (nextCfg.profiles.length === 0) return toast(t('至少保留一个模型档案', 'Keep at least one profile'), 'danger');
            pruneRemovedProfilesFromRoutes(nextCfg);
            var prevCatalogs = state.syncedCatalogs;
            var delRes = await api('/model?omitCatalog=1', { method: 'PUT', body: JSON.stringify(nextCfg) });
            if (delRes && !delRes.syncedCatalogs && prevCatalogs) delRes.syncedCatalogs = prevCatalogs;
            state.modelResp = delRes;
            state.activeProviderDetailId = null;
            toast(t('服务商已删除', 'Provider deleted'), 'info');
            origClose();
            render();
          }
        });
      };

      var contentEl = document.getElementById('providerDetailModalContent');
      var pendingQueueItem = null;
      var savingInFlight = false;
      var flushSaveQueue = async function () {
        if (savingInFlight || !pendingQueueItem) return;
        savingInFlight = true;
        var lastRefreshMode = 'full';
        try {
          while (pendingQueueItem) {
            var reqItem = pendingQueueItem;
            pendingQueueItem = null;
            lastRefreshMode = reqItem.refreshMode || 'full';
            try {
              var prevCatalogs = state.syncedCatalogs;
              var res = await api('/model?omitCatalog=1', { method: 'PUT', body: JSON.stringify(reqItem.cfg) });
              if (res && !res.syncedCatalogs && prevCatalogs) res.syncedCatalogs = prevCatalogs;
              if (!pendingQueueItem) {
                state.modelResp = res;
              } else if (res && res.pricingCatalogMeta && state.modelResp) {
                state.modelResp.pricingCatalogMeta = res.pricingCatalogMeta;
              }
              if (res && res.syncedCatalogs) state.syncedCatalogs = res.syncedCatalogs;
              if (reqItem.toastMsg !== false) {
                toast(typeof reqItem.toastMsg === 'string' && reqItem.toastMsg ? reqItem.toastMsg : t('模型与路由配置已应用', 'Model routing applied'), 'success');
              }
              if (!pendingQueueItem && state.activeProviderDetailId === providerId) {
                if (reqItem.refreshMode === 'accounts') {
                  refreshProviderAccountsSlot(providerId);
                } else if (reqItem.refreshMode === 'models') {
                  refreshProviderModelsSlot(providerId);
                } else {
                  refreshProviderDetailModal(providerId, saveCfg);
                }
              }
            } catch (err) {
              if (reqItem.rollbackCfg && state.modelResp) {
                state.modelResp.config = reqItem.rollbackCfg;
                if (state.activeProviderDetailId === providerId) {
                  if (reqItem.refreshMode === 'models') refreshProviderModelsSlot(providerId);
                  else if (reqItem.refreshMode === 'accounts') refreshProviderAccountsSlot(providerId);
                  else refreshProviderDetailModal(providerId, saveCfg);
                }
              }
              toast((err && err.message) || t('保存失败', 'Save failed'), 'danger');
            }
          }
        } finally {
          savingInFlight = false;
        }
        var bgCfg = state.modelResp && state.modelResp.config;
        if (bgCfg && (lastRefreshMode === 'models' || lastRefreshMode === 'accounts')) {
          var bgDef = bgCfg.defaultRoute || { profileId: '', effort: 'default', fallbacks: [] };
          renderPartial('modelsProviderList', renderModelsProviderListHtml(bgCfg, bgDef), function () {
            bindConnectedProviderCardEvents(saveCfg);
          });
        }
      };

      var saveCfg = async function (nextCfg, toastMsg, opts) {
        var o = opts || {};
        var rollbackCfg = null;
        if (o.optimistic && state.modelResp && state.modelResp.config) {
          rollbackCfg = state.modelResp.config;
          state.modelResp.config = nextCfg;
          if (o.refreshMode === 'models') refreshProviderModelsSlot(providerId);
          else if (o.refreshMode === 'accounts') refreshProviderAccountsSlot(providerId);
        }
        pendingQueueItem = {
          cfg: nextCfg,
          toastMsg: toastMsg,
          refreshMode: o.refreshMode || 'full',
          rollbackCfg: rollbackCfg
        };
        await flushSaveQueue();
      };

      if (contentEl) {
        bindModelsProviderListEvents(saveCfg, contentEl);
      }
    }, { wide: true, titleHtml: titleHtml });
  }

  function refreshProviderDetailModal(providerId, saveCfg, opts) {
    var contentEl = document.getElementById('providerDetailModalContent');
    var cfg = state.modelResp && state.modelResp.config;
    if (!cfg) return;
    var defRoute = cfg.defaultRoute || { profileId: '', effort: 'default', fallbacks: [] };
    if (contentEl && providerId) {
      var p = (cfg.providers || []).find(function (x) { return x.id === providerId; });
      if (p) {
        var modalCardEl = contentEl.closest ? contentEl.closest('.modal-card') : null;
        var prevScrollTop = modalCardEl ? modalCardEl.scrollTop : 0;
        contentEl.innerHTML = renderSingleProviderDetailHtml(p, cfg, defRoute);
        enhanceCustomControls(contentEl);
        bindModelsProviderListEvents(saveCfg, contentEl);
        if (modalCardEl) modalCardEl.scrollTop = prevScrollTop;
      }
      if (!(opts && opts.syncList === false)) {
        renderPartial('modelsProviderList', renderModelsProviderListHtml(cfg, defRoute), function () {
          bindConnectedProviderCardEvents(saveCfg);
        });
      }
    } else {
      render();
    }
  }

  function renderModelsPage() {
    var resp = state.modelResp;
    if (!resp || !resp.config) {
      return '<section data-page="models"><h1 class="page-title">' + esc(t('模型配置', 'Models & Routing')) + '</h1><div class="card">' + esc(t('加载中...', 'Loading...')) + '</div></section>';
    }
    if (state.modelsSubTab === 'presets') {
      state.modelsSubTab = 'providers';
      state.commonProvCat = 'free_local';
    }
    if (!state.modelsSubTab) state.modelsSubTab = 'providers';
    var cfg = resp.config;
    var providers = cfg.providers || [];
    var profiles = cfg.profiles || [];
    var defRoute = cfg.defaultRoute || { profileId: (profiles[0] && profiles[0].id) || '', effort: 'default', fallbacks: [] };
    var scRoutes = cfg.scenarioRoutes || {};
    var botRoutes = cfg.botRoutes || {};
    var defProfile = profiles.find(function (pr) { return pr.id === defRoute.profileId; }) || profiles[0] || null;
    var defProvider = defProfile ? providers.find(function (p) { return p.id === defProfile.providerId; }) : null;
    var defTest = defProfile ? state.profileTestResults[defProfile.id] : null;
    var overrideCount = SCENARIOS.filter(function (sc) { return Boolean(scRoutes[sc.key] && scRoutes[sc.key].profileId); }).length;
    var fbCount = (defRoute.fallbacks || []).length;

    var customBotOverrideCount = Object.keys(botRoutes).filter(function (bid) {
      var br = botRoutes[bid];
      if (!br || !br.profileId) return false;
      return br.profileId !== defRoute.profileId || (br.effort || 'default') !== (defRoute.effort || 'default');
    }).length;
    var heroEffortChoices = getProfileEfforts(defProfile, defRoute.effort);
    var effortPillsHtml = heroEffortChoices.map(function (ef) {
      var isAct = (defRoute.effort || 'default') === ef;
      return '<button type="button" class="effort-pill' + (isAct ? ' active' : '') + '" data-hero-effort="' + esc(ef) + '">' + esc(effortLabel(ef)) + '</button>';
    }).join('');

    var heroTestHtml = '';
    if (defTest) {
      heroTestHtml = defTest.ok
        ? '<div style="margin-top:10px;padding:8px 12px;border-radius:10px;background:var(--success-bg);font-size:12.5px;display:flex;align-items:center;gap:8px"><span class="badge badge-success">' + esc(String(defTest.latencyMs || 0)) + 'ms</span><span style="color:var(--text-primary)">' + esc(String(defTest.replyPreview || defTest.reply || 'OK').slice(0, 96)) + '</span></div>'
        : '<div style="margin-top:10px;padding:8px 12px;border-radius:10px;background:var(--danger-bg);font-size:12.5px;display:flex;align-items:center;gap:8px"><span class="badge badge-danger">' + esc(t('测试失败', 'Failed')) + '</span><span style="color:var(--danger)">' + esc(defTest.error || defTest.message || 'Error') + '</span></div>';
    }

    var heroBrandKey = resolveProfileBrandKey(defProfile, defProvider);
    var heroCtxLabel = (defProfile && defProfile.contextWindowTokens) ? fmtShortCtx(defProfile.contextWindowTokens) : t('未设置', 'Unset');
    var heroSumLabel = (defProfile && defProfile.summaryThresholdTokens) ? fmtShortCtx(defProfile.summaryThresholdTokens) : '';
    var heroPriceObj = defProfile ? defProfile.pricing : null;
    var heroPriceStr = heroPriceObj ? fmtPriceShort(heroPriceObj) : t('定价未设', 'No price');
    var heroPriceSrc = heroPriceObj ? priceSourceLabel(heroPriceObj.source) : '';
    var heroIsFree = Boolean(heroPriceObj && Number(heroPriceObj.input) === 0 && Number(heroPriceObj.output) === 0);
    var heroQuickTab = defProfile ? (state.heroQuickEditTab || null) : null;

    var heroMetaPillsHtml = defProfile
      ? '<div class="hero-meta-pills">' +
        '<button type="button" class="hero-meta-pill' + (heroQuickTab === 'ctx' ? ' active' : '') + '" id="heroQuickCtxBtn" title="' + esc(t('快速修改当前使用模型的上下文窗口与压缩阈值', 'Quickly customize active model context window')) + '">' +
        '<span>' + esc(t('上下文 ', 'Ctx ')) + '<strong>' + esc(heroCtxLabel) + '</strong>' + (heroSumLabel ? (' · ' + esc(t('压缩 ', 'Compact ')) + esc(heroSumLabel)) : '') + '</span>' +
        '<span class="pill-src">' + esc(t('调整', 'Edit')) + '</span>' +
        '</button>' +
        '<button type="button" class="hero-meta-pill' + (heroIsFree ? ' is-free' : '') + (heroQuickTab === 'price' ? ' active' : '') + '" id="heroQuickPriceBtn" title="' + esc(heroPriceObj ? fmtPriceTooltip(heroPriceObj) : t('设置或同步每百万 Token 价格', 'Set or sync price per 1M tokens')) + '">' +
        '<span class="mono">' + esc(heroPriceStr) + (heroIsFree ? '' : ' /1M') + '</span>' +
        (heroPriceSrc ? '<span class="pill-src">' + esc(heroPriceSrc) + '</span>' : '') +
        '</button>' +
        '</div>'
      : '';

    var heroQuickEditorHtml = '';
    if (defProfile && heroQuickTab) {
      var curCtxTok = Number(defProfile.contextWindowTokens || 0);
      var curSumTok = Number(defProfile.summaryThresholdTokens || 0);
      var curCtxShort = curCtxTok ? (curCtxTok >= 1000000 && curCtxTok % 1000000 === 0 ? ((curCtxTok / 1000000) + 'm') : (curCtxTok % 1024 === 0 ? (Math.round(curCtxTok / 1024) + 'k') : String(curCtxTok))) : '';
      var curSumShort = curSumTok ? (curSumTok >= 1000000 && curSumTok % 1000000 === 0 ? ((curSumTok / 1000000) + 'm') : (curSumTok % 1024 === 0 ? (Math.round(curSumTok / 1024) + 'k') : String(curSumTok))) : '';
      var refHint = state.heroRefLookup && state.heroRefLookup.model === defProfile.model ? state.heroRefLookup : null;
      var refHintHtml = '';
      if (refHint && refHint.contextWindowTokens) {
        refHintHtml = '<button type="button" class="btn btn-ghost btn-xs" id="heroApplyRefCtxBtn">' + esc(t('采用参考: ', 'Use ref: ') + fmtShortCtx(refHint.contextWindowTokens) + (refHint.source ? (' (' + refHint.source + ')') : '')) + '</button>';
      }
      var ctxPresetHtml = [64000, 128000, 200000, 256000, 400000, 512000, 1000000, 2000000].map(function (cv) {
        var lbl = cv >= 1000000 ? ((cv / 1000000) + 'M') : (Math.round(cv / 1000) + 'K');
        var isAct = curCtxTok === cv || (cv === 1000000 && curCtxTok >= 1000000 && curCtxTok <= 1050000);
        return '<button type="button" class="mq-ctx-pill' + (isAct ? ' active' : '') + '" data-hero-ctx-preset="' + cv + '">' + lbl + '</button>';
      }).join('');
      var pCur = heroPriceObj || { input: 0, output: 0, currency: 'USD', source: '' };

      heroQuickEditorHtml =
        '<div class="hero-quick-editor" id="heroQuickEditor">' +
        '<div class="row" style="justify-content:space-between;align-items:center;margin-bottom:10px;gap:8px;flex-wrap:wrap">' +
        '<div class="hero-quick-tabs">' +
        '<button type="button" class="hero-quick-tab' + (heroQuickTab === 'ctx' ? ' active' : '') + '" data-hero-quick-tab="ctx">' + esc(t('上下文与压缩', 'Context & Compaction')) + '</button>' +
        '<button type="button" class="hero-quick-tab' + (heroQuickTab === 'price' ? ' active' : '') + '" data-hero-quick-tab="price">' + esc(t('模型价格 ($/1M)', 'Pricing ($/1M)')) + '</button>' +
        '</div>' +
        '<button type="button" class="btn btn-ghost btn-xs" id="heroQuickCloseBtn">' + esc(t('收起', 'Close')) + '</button>' +
        '</div>' +
        (heroQuickTab === 'ctx'
          ? '<div style="display:flex;flex-direction:column;gap:8px">' +
            '<div class="mq-ctx-pills">' + ctxPresetHtml + refHintHtml + '</div>' +
            '<div class="row" style="gap:8px;flex-wrap:wrap;align-items:flex-end">' +
            '<div class="field-group hero-quick-field" style="margin:0;width:160px"><label class="field-label">' + esc(t('上下文窗口', 'Context Window')) + '</label><input class="input mono" id="heroCtxInput" style="height:32px;font-size:12.5px" placeholder="1m / 200k / 128000" value="' + esc(curCtxShort) + '" /></div>' +
            '<div class="field-group hero-quick-field" style="margin:0;width:160px"><label class="field-label">' + esc(t('自动压缩阈值', 'Compaction Threshold')) + '</label><input class="input mono" id="heroSumInput" style="height:32px;font-size:12.5px" placeholder="400k / 75%" value="' + esc(curSumShort) + '" /></div>' +
            '<div class="field-group hero-quick-field" style="margin:0"><label class="field-label">' + esc(t('压缩模式', 'Compaction')) + '</label>' + contextModeSelectHtml('heroContextMode', contextModeOf(defProfile), ' style="height:32px;font-size:12.5px"') + '</div>' +
            '<button type="button" class="btn btn-sm" id="heroSaveCtxBtn" style="height:32px">' + esc(t('保存生效', 'Save & Apply')) + '</button>' +
            '</div>' +
            '<div id="heroContextModeHint">' + contextModeHintHtml(defProfile) + '</div>' +
            '<div style="font-size:11px;color:var(--text-muted)">' + esc(t('支持简写（如 128k、200k、1m）或精确 token 数；仅修改当前主模型，不会被备用模型压低。', 'Supports shorthand (128k, 200k, 1m) or exact tokens; updates only this model without being clamped by fallbacks.')) + '</div>' +
            '</div>'
          : '<div style="display:flex;flex-direction:column;gap:8px">' +
            '<div class="row" style="gap:8px;flex-wrap:wrap;align-items:flex-end">' +
            '<div class="field-group hero-quick-field" style="margin:0;width:118px"><label class="field-label">' + esc(t('输入 $/1M', 'Input $/1M')) + '</label><input class="input mono" id="heroPriceIn" type="number" step="any" min="0" style="height:32px;font-size:12.5px" value="' + esc(String(pCur.input != null ? pCur.input : '')) + '" /></div>' +
            '<div class="field-group hero-quick-field" style="margin:0;width:118px"><label class="field-label">' + esc(t('输出 $/1M', 'Output $/1M')) + '</label><input class="input mono" id="heroPriceOut" type="number" step="any" min="0" style="height:32px;font-size:12.5px" value="' + esc(String(pCur.output != null ? pCur.output : '')) + '" /></div>' +
            '<div class="field-group hero-quick-field" style="margin:0;width:118px"><label class="field-label">' + esc(t('缓存读 $/1M', 'Cache R $/1M')) + '</label><input class="input mono" id="heroPriceCR" type="number" step="any" min="0" style="height:32px;font-size:12.5px" value="' + esc(pCur.cacheRead != null ? String(pCur.cacheRead) : '') + '" /></div>' +
            '<div class="field-group hero-quick-field" style="margin:0;width:118px"><label class="field-label">' + esc(t('缓存写 $/1M', 'Cache W $/1M')) + '</label><input class="input mono" id="heroPriceCW" type="number" step="any" min="0" style="height:32px;font-size:12.5px" value="' + esc(pCur.cacheWrite != null ? String(pCur.cacheWrite) : '') + '" /></div>' +
            '<button type="button" class="btn btn-sm" id="heroSavePriceBtn" style="height:32px">' + esc(t('保存价格', 'Save Price')) + '</button>' +
            '<button type="button" class="btn btn-secondary btn-sm" id="heroResetPriceBtn" style="height:32px">' + esc(t('恢复参考价', 'Reset Ref')) + '</button>' +
            '</div>' +
            '<div style="font-size:11px;color:var(--text-muted)">' + esc(t('默认优先使用 OpenRouter / models.dev（Magpie 同源）与内置参考价；保存自定义值后立即写入用量报表。', 'Defaults use OpenRouter / models.dev (Magpie source) and builtin presets; custom prices apply immediately to usage reports.')) + '</div>' +
            '</div>') +
        '</div>';
    }

    var heroHtml =
      '<div class="model-hero">' +
      '<div class="row model-hero-main" style="justify-content:space-between;align-items:center;gap:14px">' +
      '<div class="row model-hero-identity" style="gap:12px;min-width:0;flex:1">' +
      renderBrandLogoTile(heroBrandKey, defProvider ? defProvider.name : (defProfile ? defProfile.name : 'AI'), 'lg') +
      '<div style="min-width:0;flex:1">' +
      '<div class="row" style="gap:6px"><span style="font-size:12px;color:var(--text-muted);font-weight:600">' + esc(t('当前默认主模型', 'Active Primary Model')) + '</span>' +
      (defProfile ? '<span class="badge badge-success">' + esc(t('已就绪', 'Active')) + '</span>' : '<span class="badge badge-warning">' + esc(t('未指定', 'Unset')) + '</span>') +
      (fbCount > 0 ? '<span class="badge">' + fbCount + esc(t(' 个备用', ' fallback')) + '</span>' : '') +
      (customBotOverrideCount > 0 ? '<button type="button" class="badge badge-info" style="border:none;cursor:pointer" data-models-subtab="routing" title="' + esc(t('查看单 Bot 专属路由覆盖', 'View per-Bot route overrides')) + '">' + esc(customBotOverrideCount + t(' 个 Bot 已独立配置', ' Bot(s) customized')) + '</button>' : '') +
      '</div>' +
      '<div class="row" style="gap:6px;margin-top:3px">' +
      '<button type="button" class="mp-hero-switch" id="heroModelPickerBtn" title="' + esc(t('点击切换默认模型', 'Click to switch default model')) + '">' +
      '<strong style="font-size:15.5px">' + esc(defProfile ? defProfile.name : t('尚未配置模型', 'None selected')) + '</strong>' +
      (defProfile ? '<span class="badge mono">' + esc(defProfile.model) + '</span>' : '') +
      CHEV_DOWN_SVG +
      '</button>' +
      '</div>' +
      '<div style="font-size:12px;color:var(--text-secondary);margin-top:2px">' + esc(defProvider ? (defProvider.name + ' · ' + defProvider.apiFormat) : (profiles.length + t(' 个可用档案', ' profiles'))) + '</div>' +
      heroMetaPillsHtml +
      '</div>' +
      '</div>' +
      '<div class="row model-hero-actions" style="gap:8px;flex-wrap:wrap;justify-content:flex-end">' +
      '<div class="effort-pills" style="flex-wrap:wrap;max-width:100%" title="' + esc(t('推理强度', 'Reasoning effort')) + '">' + effortPillsHtml + '</div>' +
      (defProfile ? '<button type="button" class="btn btn-secondary btn-sm" id="testDefaultModelBtn">' + esc(t('测试', 'Test')) + '</button>' : '') +
      '</div>' +
      '</div>' +
      heroQuickEditorHtml +
      heroTestHtml +
      '</div>';

    var subTabsHtml =
      '<div class="subtab-bar">' +
      '<button type="button" class="subtab-btn' + (state.modelsSubTab === 'providers' ? ' active' : '') + '" data-models-subtab="providers">' + esc(t('服务商与 OAuth', 'Providers & OAuth')) + '<span class="subtab-count">' + providers.length + ' / ' + profiles.length + '</span></button>' +
      '<button type="button" class="subtab-btn' + (state.modelsSubTab === 'routing' ? ' active' : '') + '" data-models-subtab="routing">' + esc(t('路由与备用', 'Routing & Fallbacks')) + '<span class="subtab-count">' + overrideCount + '</span></button>' +
      '<button type="button" class="subtab-btn' + (state.modelsSubTab === 'plugins' ? ' active' : '') + '" data-models-subtab="plugins">' + esc(t('提供商插件', 'Provider Plugins')) + '<span class="subtab-count">' + ((state.installedProviderPlugins || []).length + (state.magpieInstalledPlugins || []).length) + '</span></button>' +
      '</div>';

    var bodyHtml = '';
    if (state.modelsSubTab === 'providers') {
      var oauthCatalog = state.oauthCatalog || [];
      var oauthAccounts = state.oauthAccounts || [];
      var oauthQuotas = state.oauthQuotas || [];
      var subCatalog = (state.subscriptionCatalog && state.subscriptionCatalog.length > 0) ? state.subscriptionCatalog : oauthCatalog;

      var quotaCardsHtml = oauthQuotas.length > 0
        ? '<div class="magpie-quota-grid">' + oauthQuotas.map(renderMagpieQuotaCardHtml).join('') + '</div>'
        : '';

      var oauthPanelHtml =
        '<div id="oauthOnboardingPanel" style="margin-bottom:14px">' +
        '<div class="mq-section-header">' +
        '<div class="mq-section-title-inline"><strong>' + esc(t('OAuth 订阅与额度', 'OAuth Subscriptions & Quotas')) + '</strong><span class="badge badge-info">' + oauthAccounts.length + esc(t(' 个已连账号', ' connected')) + '</span></div>' +
        '<div class="row" style="gap:6px">' +
        '<button class="btn btn-secondary btn-xs" type="button" id="oauthImportGlobalBtn">' + esc(t('导入 JSON', 'Import JSON')) + '</button>' +
        (oauthAccounts.length > 0 ? '<button class="btn btn-secondary btn-xs" type="button" id="oauthRefreshAllBtn">' + esc(t('刷新', 'Refresh')) + '</button>' : '') +
        '</div>' +
        '</div>' +
        quotaCardsHtml +
        '</div>';

      var subTilesHtml = subCatalog.map(function (tpl) {
        var linkedCount = tpl.connectedCount != null
          ? tpl.connectedCount
          : oauthAccounts.filter(function (a) { return a.oauthProviderId === tpl.oauthProviderId; }).length;
        var iconKey = tpl.iconKey || resolveModelBrandKey(tpl.displayName, tpl.defaultBaseUrl, tpl.oauthProviderId);
        var shortLabel = tpl.shortName || cleanOAuthDisplayName(tpl.displayName, tpl.oauthProviderId);
        var customSvg = tpl.iconSvg || findPluginCustomSvg('', tpl.oauthProviderId);
        var dotHtml = linkedCount > 0
          ? ('<span class="mq-dot-on"></span>' + (linkedCount > 1 ? '<span class="mq-dot-count">' + linkedCount + '</span>' : ''))
          : '';
        var riskHtml = tpl.riskNotice
          ? '<span class="mq-risk-pill"><span class="mq-risk-dot"></span>' + esc(t(tpl.riskNotice, 'Ban risk')) + '</span>'
          : '';
        var tileAttr = tpl.isMagpiePlugin
          ? ('data-magpie-auth-start="' + esc(tpl.magpieProviderId || '') + '" data-magpie-auth-name="' + esc(tpl.displayName || shortLabel) + '"')
          : ('data-oauth-start="' + esc(tpl.oauthProviderId) + '"');
        return (
          '<button type="button" class="mq-sub-tile" ' + tileAttr + ' title="' + esc(tpl.displayName || shortLabel) + '">' +
          renderProviderIcon(iconKey, 17, customSvg) +
          '<span class="mq-sub-tile-name">' + esc(shortLabel) + '</span>' +
          dotHtml +
          riskHtml +
          '</button>'
        );
      }).join('');

      var puzzleSvg = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" style="flex-shrink:0"><path d="M19.439 7.85c-.049.322.059.648.289.878l1.568 1.568c.47.47.706 1.087.706 1.704s-.235 1.233-.706 1.704l-1.611 1.611a.98.98 0 0 1-.837.276c-.47-.07-.802-.48-.968-.925a2.501 2.501 0 1 0-3.214 3.214c.446.166.855.497.925.968a.979.979 0 0 1-.276.837l-1.61 1.61a2.404 2.404 0 0 1-1.705.707 2.402 2.402 0 0 1-1.704-.706l-1.568-1.568a1.026 1.026 0 0 0-.877-.29c-.493.074-.84.504-1.02.968a2.5 2.5 0 1 1-3.237-3.237c.464-.18.894-.527.967-1.02a1.026 1.026 0 0 0-.289-.877l-1.568-1.568A2.402 2.402 0 0 1 1.998 12c0-.617.236-1.234.706-1.704L4.23 8.77c.24-.24.581-.353.917-.303.515.077.877.528 1.073 1.01a2.5 2.5 0 1 0 3.259-3.259c-.482-.196-.933-.558-1.01-1.073-.05-.336.062-.676.303-.917l1.525-1.525A2.402 2.402 0 0 1 12 1.998c.617 0 1.234.236 1.704.706l1.568 1.568c.23.23.556.338.877.29.493-.074.84-.504 1.02-.968a2.5 2.5 0 1 1 3.237 3.237c-.464.18-.894.527-.967 1.02Z"/></svg>';
      subTilesHtml +=
        '<button type="button" class="mq-sub-tile more" data-open-provider-plugins="1">' +
        puzzleSvg +
        '<span class="mq-sub-tile-name">' + esc(t('插件中还有更多', 'More in plugins')) + '</span>' +
        '</button>';

      var subscriptionPanelHtml =
        '<div class="mq-sub-panel">' +
        '<div class="mq-section-header" style="margin-bottom:8px">' +
        '<div class="mq-section-title-inline"><strong>' + esc(t('订阅', 'Subscriptions')) + '</strong><span class="mq-sub-hint">' + esc(t('登录即可，无需密钥', 'Sign in, no API key needed')) + '</span></div>' +
        '</div>' +
        '<div class="mq-sub-grid">' + subTilesHtml + '</div>' +
        '</div>';

      var commonCatalog = state.providerCatalog || [];
      var curCat = state.commonProvCat || 'all';
      var catQuery = (state.commonProvSearch || '').trim().toLowerCase();
      var instPlugins = (state.installedProviderPlugins || []).filter(function (ip) { return ip.enabled && ip.manifest && ip.manifest.authType !== 'oauth'; });
      var combinedCatalog = commonCatalog.slice();
      instPlugins.forEach(function (ip) {
        var m = ip.manifest;
        combinedCatalog.push({
          id: m.id,
          name: m.name,
          nameZh: m.nameZh || m.name,
          category: 'plugin',
          iconKey: m.iconKey || m.id,
          iconSvg: m.iconSvg || '',
          apiFormat: m.apiFormat || 'openai',
          baseUrl: m.baseUrl,
          requiresKey: m.authType !== 'none',
          models: m.defaultModels || [],
          description: m.description || '',
          descriptionZh: m.descriptionZh || m.description || '',
          websiteUrl: m.websiteUrl || '',
          docsUrl: m.apiKeyUrl || m.websiteUrl || ''
        });
      });

      var filteredCatalog = combinedCatalog.filter(function (item) {
        if (curCat === 'free_local') {
          if (item.category !== 'local' && !item.freeTier && item.requiresKey !== false) return false;
        } else if (curCat === 'decision') {
          var hasDec = item.category === 'decision' || (Array.isArray(item.mediaModels) && item.mediaModels.some(function (mm) { return mm && mm.modality === 'decision'; }));
          if (!hasDec) return false;
        } else if (curCat !== 'all' && item.category !== curCat) {
          return false;
        }
        if (catQuery) {
          var hay = ((item.name || '') + ' ' + (item.nameZh || '') + ' ' + (item.id || '') + ' ' + (item.baseUrl || '')).toLowerCase();
          if (hay.indexOf(catQuery) === -1) return false;
        }
        return true;
      });

      var catTabsHtml = [
        ['all', t('全部', 'All')],
        ['media', t('语音与媒体', 'Voice & Media')],
        ['decision', t('决策 / 审核', 'Decision & Guardrail')],
        ['free_local', t('免费 / 本地', 'Free & Local')],
        ['global', t('国际常用', 'Global')],
        ['cn', t('国内直连', 'China')],
        ['aggregator', t('聚合网关', 'Aggregators')]
      ].map(function (entry) {
        return '<button type="button" class="mq-filter-tab' + (curCat === entry[0] ? ' active' : '') + '" data-prov-cat="' + entry[0] + '">' + esc(entry[1]) + '</button>';
      }).join('');

      var catalogTilesHtml = filteredCatalog.map(function (item) {
        if (item.variantOf && filteredCatalog.some(function (other) { return other.id === item.variantOf; })) return '';
        var variants = providerPresetVariants(item);
        var matchedProv = variants.some(function (variant) { return connectedPresetProvider(variant, providers); });
        var label = t(item.nameZh || item.name, item.name);
        var tileTitle = variants.length > 1
          ? variants.map(function (v) { return t(v.nameZh || v.name, v.name); }).join(' / ')
          : item.baseUrl || label;
        var tagHtml = matchedProv
          ? '<span class="mq-dot-on"></span>'
          : (!item.requiresKey
              ? '<span class="mq-free-tag">' + esc(t('免 Key', 'No Key')) + '</span>'
              : (item.freeTier ? '<span class="mq-free-tag">' + esc(t('免费', 'Free')) + '</span>' : ''));
        return (
          '<button type="button" class="mq-sub-tile" data-quick-provider="' + esc(item.id) + '" title="' + esc(tileTitle) + '">' +
          renderProviderIcon(item.iconKey || item.id, 17, item.iconSvg || '') +
          '<span class="mq-sub-tile-name">' + esc(label) + '</span>' +
          (variants.length > 1 ? '<span class="badge">' + variants.length + '</span>' : '') +
          tagHtml +
          '</button>'
        );
      }).join('');

      var commonCatalogPanelHtml =
        '<div class="mq-sub-panel">' +
        '<div class="mq-section-header" style="flex-wrap:wrap;gap:8px;margin-bottom:10px">' +
        '<div class="mq-section-title-inline"><strong>' + esc(t('常用提供商', 'Common Providers')) + '</strong><span class="mq-sub-hint">' + esc(t('含免费额度与本地模型预设，一键填入端点', 'Includes free tiers & local presets with 1-click setup')) + '</span></div>' +
        '<div class="row" style="gap:6px;flex-wrap:wrap">' +
        catTabsHtml +
        '<input class="input" id="commonProvSearchInput" style="width:155px;height:26px;font-size:11.5px;border-radius:7px;padding:0 9px" value="' + esc(state.commonProvSearch || '') + '" placeholder="' + esc(t('筛选提供商...', 'Filter...')) + '" />' +
        '</div>' +
        '</div>' +
        '<div class="mq-catalog-grid">' + (catalogTilesHtml || '<span style="font-size:12px;color:var(--text-muted);padding:4px">' + esc(t('无匹配提供商', 'No matching providers')) + '</span>') + '</div>' +
        '</div>';

      var connectedProvidersHtml = '<div id="modelsProviderList">' + renderModelsProviderListHtml(cfg, defRoute) + '</div>';
      bodyHtml = oauthQuotas.length > 0
        ? (oauthPanelHtml + connectedProvidersHtml + subscriptionPanelHtml + commonCatalogPanelHtml)
        : (connectedProvidersHtml + oauthPanelHtml + subscriptionPanelHtml + commonCatalogPanelHtml);
    } else if (state.modelsSubTab === 'routing') {
      var effortOpts = function (selectedEffort, profileId) {
        var curEf = selectedEffort || 'default';
        var pf = profileId ? profiles.find(function (x) { return x.id === profileId; }) : null;
        var list = getProfileEfforts(pf || defProfile, curEf);
        if (curEf === 'auto' && list.indexOf('auto') === -1) list.unshift('auto');
        return list.map(function (ef) {
          return '<option value="' + esc(ef) + '"' + (ef === curEf ? ' selected' : '') + '>' + esc(effortLabel(ef)) + '</option>';
        }).join('');
      };

      var profileTunePill = function (pid) {
        var pf = profiles.find(function (x) { return x.id === pid; });
        if (!pf) return '';
        var cTxt = fmtShortCtx(pf.contextWindowTokens) || '—';
        var prTxt = pf.pricing ? fmtPriceShort(pf.pricing) : '';
        return '<button type="button" class="route-tune-pill" data-quick-tune-profile="' + esc(pf.id) + '" title="' + esc(t('点击快速调整上下文窗口与价格', 'Click to tune context window & price')) + '">' + esc(cTxt + (prTxt ? (' · ' + prTxt) : '')) + '</button>';
      };

      var fallbacksHtml = (defRoute.fallbacks || []).map(function (fb, idx) {
        return (
          '<div class="route-chain-row">' +
          '<span class="route-step-badge">' + esc(t('备用 ', 'Fallback ')) + (idx + 1) + '</span>' +
          renderModelPickerTriggerHtml({
            selectedProfileId: fb.profileId,
            dataAttr: 'data-fb-profile',
            dataVal: String(idx),
            triggerDataAttr: 'data-fb-picker',
            triggerDataVal: String(idx),
            wrapStyle: 'flex:1;min-width:180px'
          }) +
          profileTunePill(fb.profileId) +
          '<select class="select" data-select-compact="1" style="width:108px;flex-shrink:0" data-fb-effort="' + idx + '">' + effortOpts(fb.effort, fb.profileId) + '</select>' +
          '<button type="button" class="route-del-btn" data-del-fb="' + idx + '" title="' + esc(t('移除备用模型', 'Remove fallback')) + '">' + CLOSE_X_SVG + '</button>' +
          '</div>'
        );
      }).join('');

      var scenariosHtml = SCENARIOS.map(function (sc) {
        var cur = scRoutes[sc.key] || { profileId: '', effort: 'default' };
        var isCustomSc = Boolean(cur.profileId);
        var isVoiceSc = sc.key === 'voiceCall';
        var meta = SCENARIO_META[sc.key] || { descZh: '', descEn: '', svg: '' };
        return (
          '<div class="scenario-card' + (isCustomSc ? ' is-custom' : '') + '" data-sc-card="' + esc(sc.key) + '">' +
          '<div class="scenario-card-head">' +
          '<div class="scenario-card-title-wrap">' +
          (meta.svg ? '<div class="scenario-icon-box">' + meta.svg + '</div>' : '') +
          '<div style="min-width:0">' +
          '<div style="font-size:13px;font-weight:600;color:var(--text-primary);line-height:1.25">' + esc(t(sc.zh, sc.en)) + '</div>' +
          ((meta.descZh || meta.descEn) ? '<div class="scenario-desc">' + esc(t(meta.descZh, meta.descEn)) + '</div>' : '') +
          '</div>' +
          '</div>' +
          (isCustomSc
            ? '<span class="badge badge-info" data-sc-badge="' + esc(sc.key) + '">' + esc(t('已自定义', 'Custom')) + '</span>'
            : '<span class="scenario-pill-inherit" data-sc-badge="' + esc(sc.key) + '">' + esc(isVoiceSc ? t('跟随 Bot', 'Follow Bot') : t('沿用默认', 'Default')) + '</span>') +
          '</div>' +
          '<div class="row" style="gap:8px;flex-wrap:nowrap">' +
          renderModelPickerTriggerHtml({
            selectedProfileId: cur.profileId,
            allowInherit: true,
            emptyLabel: isVoiceSc ? t('跟随 Bot 模型', 'Follow Bot Model') : undefined,
            dataAttr: 'data-sc-profile',
            dataVal: sc.key,
            triggerDataAttr: 'data-sc-picker',
            triggerDataVal: sc.key,
            wrapStyle: 'flex:1;min-width:140px'
          }) +
          '<select class="select" data-select-compact="1"' + (!isCustomSc ? ' data-select-muted="1"' : '') + ' style="width:108px;flex-shrink:0" data-sc-effort="' + esc(sc.key) + '">' + effortOpts(cur.effort, cur.profileId || defRoute.profileId) + '</select>' +
          '</div>' +
          '</div>'
        );
      }).join('');

      var bots = state.bots || [];
      var botVoiceRoutes = cfg.botVoiceRoutes || {};
      var botRoutesRowsHtml = bots.map(function (b) {
        var curBr = botRoutes[b.id] || { profileId: '', effort: 'default', fallbacks: [] };
        var curBvr = botVoiceRoutes[b.id] || { profileId: '', effort: 'default' };
        var isCustomBot = Boolean(curBr.profileId);
        var botFbs = Array.isArray(curBr.fallbacks) ? curBr.fallbacks : [];
        var botFbRowsHtml = isCustomBot && botFbs.length > 0
          ? '<div class="bot-fb-list">' +
            botFbs.map(function (fb, fi) {
              return (
                '<div class="bot-fb-row">' +
                '<span class="route-step-badge is-bot-fb">' + esc(t('次选 ', 'FB ')) + (fi + 1) + '</span>' +
                renderModelPickerTriggerHtml({
                  selectedProfileId: fb.profileId,
                  dataAttr: 'data-bot-fb-profile="' + esc(b.id) + '" data-bot-fb-index',
                  dataVal: String(fi),
                  triggerDataAttr: 'data-bot-fb-picker="' + esc(b.id) + '" data-bot-fb-index',
                  triggerDataVal: String(fi),
                  wrapStyle: 'flex:1;min-width:160px'
                }) +
                profileTunePill(fb.profileId) +
                '<select class="select" data-select-compact="1" style="width:104px;flex-shrink:0" data-bot-fb-effort="' + esc(b.id) + '" data-bot-fb-index="' + fi + '">' + effortOpts(fb.effort, fb.profileId) + '</select>' +
                '<div class="bot-fb-move-group">' +
                '<button type="button" class="bot-fb-move-btn" data-move-bot-fb-up="' + esc(b.id) + '" data-bot-fb-index="' + fi + '"' + (fi === 0 ? ' disabled' : '') + ' title="' + esc(t('上移', 'Move up')) + '">↑</button>' +
                '<button type="button" class="bot-fb-move-btn" data-move-bot-fb-down="' + esc(b.id) + '" data-bot-fb-index="' + fi + '"' + (fi >= botFbs.length - 1 ? ' disabled' : '') + ' title="' + esc(t('下移', 'Move down')) + '">↓</button>' +
                '</div>' +
                '<button type="button" class="route-del-btn" data-del-bot-fb="' + esc(b.id) + '" data-bot-fb-index="' + fi + '" title="' + esc(t('移除次选模型', 'Remove fallback')) + '">' + CLOSE_X_SVG + '</button>' +
                '</div>'
              );
            }).join('') +
            (botFbs.length < 12
              ? '<div class="row" style="justify-content:flex-end;margin-top:2px"><button type="button" class="btn btn-ghost btn-xs" data-add-bot-fb="' + esc(b.id) + '">+ ' + esc(t('添加次选回退模型', 'Add Fallback')) + ' (' + botFbs.length + '/12)</button></div>'
              : '') +
            '</div>'
          : '';
        return (
          '<div class="bot-route-block">' +
          '<div class="bot-route-primary">' +
          '<div class="row" style="gap:10px;min-width:0;flex:1;flex-wrap:nowrap">' +
          RokBotSvg.botAvatar(b.avatarStyle || 'orb', b.avatarColor || 'blue', 32) +
          '<div style="min-width:0">' +
          '<div style="font-size:13px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(b.name || b.id) + (botFbs.length > 0 ? ' <span class="badge badge-info" style="font-size:10px;padding:1px 6px">' + esc(t(botFbs.length + ' 次选', botFbs.length + ' FB')) + '</span>' : '') + '</div>' +
          '<div class="mono" style="font-size:11px;color:var(--text-muted)">' + esc(b.id) + '</div>' +
          '</div>' +
          '</div>' +
          '<div class="bot-route-controls">' +
          renderModelPickerTriggerHtml({
            selectedProfileId: curBr.profileId,
            allowInherit: true,
            dataAttr: 'data-bot-override-profile',
            dataVal: b.id,
            triggerDataAttr: 'data-bot-override-picker',
            triggerDataVal: b.id,
            wrapStyle: 'width:240px;max-width:42vw'
          }) +
          (isCustomBot ? profileTunePill(curBr.profileId) : '') +
          '<select class="select" data-select-compact="1"' + (!isCustomBot ? ' data-select-muted="1"' : '') + ' style="width:104px;flex-shrink:0" data-bot-override-effort="' + esc(b.id) + '">' + effortOpts(curBr.effort, curBr.profileId || defRoute.profileId) + '</select>' +
          (botFbs.length < 12 ? '<button type="button" class="btn btn-secondary btn-xs" style="white-space:nowrap;flex-shrink:0" data-add-bot-fb="' + esc(b.id) + '" title="' + esc(t('为该 Bot 添加次选回退模型', 'Add fallback model for this Bot')) + '">+ ' + esc(t('次选', 'FB')) + '</button>' : '') +
          '</div>' +
          '</div>' +
          '<div class="row" style="gap:8px;justify-content:flex-end;margin-top:6px;padding-top:6px;border-top:1px dashed var(--border-subtle)">' +
          '<span style="font-size:11.5px;color:var(--text-muted)">' + esc(t('语音通话模型', 'Voice call model')) + '</span>' +
          renderModelPickerTriggerHtml({
            selectedProfileId: curBvr.profileId,
            allowInherit: true,
            emptyLabel: t('跟随 Bot / 全局通话模型', 'Follow Bot / Global Voice'),
            dataAttr: 'data-bot-voice-profile',
            dataVal: b.id,
            triggerDataAttr: 'data-bot-voice-picker',
            triggerDataVal: b.id,
            wrapStyle: 'width:240px;max-width:46vw'
          }) +
          '</div>' +
          botFbRowsHtml +
          '</div>'
        );
      }).join('');

      var botRoutesCardHtml =
        '<div class="card-flush" style="margin-bottom:16px" id="botRoutesCard">' +
        '<div class="row" style="padding:14px 18px;border-bottom:1px solid var(--border-subtle);justify-content:space-between">' +
        '<div><strong style="font-size:14px">' + esc(t('单 Bot 专属模型路由', 'Per-Bot Model Routes')) + '</strong><div style="font-size:12px;color:var(--text-muted);margin-top:2px">' + esc(t('为特定 Bot 指定专属主模型与最多 12 个有序次选回退模型，未指定时沿用默认主路由', 'Assign a primary model and up to 12 ordered fallback models per Bot')) + '</div></div>' +
        '<button type="button" class="btn btn-secondary btn-sm" id="saveBotRoutesBtn">' + esc(t('保存 Bot 路由', 'Save Bot Routes')) + '</button>' +
        '</div>' +
        (botRoutesRowsHtml || '<div class="list-row" style="color:var(--text-muted)">' + esc(state.botsLoading ? t('正在加载 Bot 列表...', 'Loading Bots...') : t('暂无可用 Bot', 'No Bots available')) + '</div>') +
        '</div>';

      var logRows = (state.routingLog || []).map(function (e) {
        var okText = 'OK';
        if (e.label !== undefined || e.latencyMs !== undefined) {
          var metaParts = [];
          if (e.label !== undefined) metaParts.push(e.label === null ? 'null' : String(e.label));
          if (e.latencyMs !== undefined) metaParts.push(String(e.latencyMs) + 'ms');
          if (metaParts.length > 0) okText = 'OK · ' + metaParts.join(' ');
        }
        return '<tr><td>' + esc(fmtTime(e.atMs)) + '</td><td class="mono">' + esc(e.agentId) + '</td><td>' + esc(e.scenario || 'chat') + '</td><td class="mono">' + esc(e.model) + '</td><td>' + esc(String(e.attempt || 1)) + '</td><td>' + (e.ok ? '<span class="badge badge-success">' + esc(okText) + '</span>' : '<span class="badge badge-danger">' + esc(e.error || 'ERR') + '</span>') + '</td></tr>';
      }).join('');

      bodyHtml =
        '<div class="route-chain-card">' +
        '<div class="route-chain-head"><div><strong style="font-size:14px">' + esc(t('主路由与备用链', 'Primary Route & Fallbacks')) + '</strong><div style="font-size:12px;color:var(--text-muted);margin-top:2px">' + esc(t('仅在主模型未输出内容或失败时按顺序降级尝试备用模型', 'Fallbacks trigger sequentially only when primary emits no output')) + '</div></div><button type="button" class="btn btn-sm" id="saveRoutingBtn">' + esc(t('保存路由', 'Save Routing')) + '</button></div>' +
        '<div class="route-chain-body">' +
        '<div class="route-chain-row"><span class="route-step-badge is-primary">' + esc(t('主模型', 'Primary')) + '</span>' +
        renderModelPickerTriggerHtml({
          selectedProfileId: defRoute.profileId,
          inputId: 'defRouteProfile',
          triggerId: 'defRoutePickerBtn',
          wrapStyle: 'flex:1;min-width:180px'
        }) +
        profileTunePill(defRoute.profileId) +
        '<select class="select" data-select-compact="1" id="defRouteEffort" style="width:108px;flex-shrink:0">' + effortOpts(defRoute.effort, defRoute.profileId) + '</select>' +
        '<span class="route-row-spacer" aria-hidden="true"></span></div>' +
        fallbacksHtml +
        '<div class="row" style="margin-top:4px;justify-content:flex-end"><button type="button" class="btn btn-secondary btn-sm" id="addFallbackBtn">+ ' + esc(t('添加备用模型', 'Add Fallback')) + '</button></div>' +
        '</div>' +
        '</div>' +

        '<div class="section-head"><span class="section-title">' + esc(t('场景专属路由', 'Scenario Routes')) + '</span></div>' +
        '<div class="scenario-grid" style="margin-bottom:18px">' + scenariosHtml + '</div>' +

        (function () {
          var pr = state.promptsResp || { locale: 'en', prompts: [] };
          var pLocale = pr.locale === 'zh' ? 'zh' : 'en';
          var pList = Array.isArray(pr.prompts) ? pr.prompts : [];
          var parentMeta = null;
          for (var pi = 0; pi < pList.length; pi++) {
            if (pList[pi] && pList[pi].role === 'parent') { parentMeta = pList[pi]; break; }
          }
          var editorOpen = Boolean(state.promptEditorOpen);
          var activeRole = state.promptEditorRole || 'parent';
          var detail = state.promptEditorDetail;
          var badges = '';
          if (parentMeta) {
            badges += ' <span class="badge">' + esc(Math.round((parentMeta.charCount || 0) / 100) / 10 + 'K ' + t('字符', 'chars') + ' · ~' + Math.round((parentMeta.estimatedTokens || 0) / 100) / 10 + 'K tok') + '</span>';
            if (parentMeta.modified) badges += ' <span class="badge">' + esc(t('已自定义', 'Customized')) + '</span>';
            if (parentMeta.upstreamUpdated) badges += ' <span class="badge" style="color:var(--warning,#d97706)">' + esc(t('官方模板已更新', 'Upstream updated')) + '</span>';
          }
          var editorHtml = '';
          if (editorOpen) {
            var roleOpts = [
              { id: 'parent', zh: '主对话 (parent)', en: 'Main Chat (parent)' },
              { id: 'automation', zh: '定时任务 (automation)', en: 'Automation (automation)' },
              { id: 'generalPurpose', zh: '通用子代理 (generalPurpose)', en: 'General Worker (generalPurpose)' },
              { id: 'computerUse', zh: '桌面子代理 (computerUse)', en: 'Desktop Worker (computerUse)' },
              { id: 'browserUse', zh: '浏览器子代理 (browserUse)', en: 'Browser Worker (browserUse)' }
            ].map(function (r) {
              return '<option value="' + esc(r.id) + '"' + (activeRole === r.id ? ' selected' : '') + '>' + esc(t(r.zh, r.en)) + '</option>';
            }).join('');
            var warnings = (detail && Array.isArray(detail.warnings)) ? detail.warnings : [];
            var warnHtml = warnings.length > 0
              ? '<div style="margin:8px 0;padding:8px 12px;border-radius:8px;background:rgba(217,119,6,0.1);border:1px solid rgba(217,119,6,0.3);font-size:12px">' +
                '<strong>' + esc(t('护栏提醒（不阻断保存）', 'Guardrail warnings (advisory)')) + '</strong>: ' +
                esc(warnings.join(' | ')) + '</div>'
              : '';
            var contentVal = state.promptEditorDraft !== undefined ? state.promptEditorDraft : ((detail && detail.content) || '');
            var revInfo = detail
              ? esc(t('版本', 'Rev') + ' #' + (detail.revision || 0) + ' · ' + (detail.charCount || contentVal.length) + ' ' + t('字符', 'chars') + ' · ~' + (detail.estimatedTokens || 0) + ' tok')
              : esc(t('加载中…', 'Loading…'));
            editorHtml =
              '<div style="border-top:1px solid var(--border);padding:14px 18px">' +
              '<div class="row" style="gap:10px;flex-wrap:wrap;justify-content:space-between;align-items:center;margin-bottom:10px">' +
              '<select id="promptRoleSelect" class="select" data-select-compact="1" style="min-width:220px">' + roleOpts + '</select>' +
              '<span style="font-size:12px;color:var(--text-muted)">' + revInfo + '</span>' +
              '</div>' +
              warnHtml +
              '<textarea id="promptEditorTextarea" class="textarea mono" rows="16" style="width:100%;font-size:12px;line-height:1.45;min-height:240px">' + esc(contentVal) + '</textarea>' +
              '<div class="row" style="gap:8px;flex-wrap:wrap;justify-content:space-between;margin-top:10px">' +
              '<div class="row" style="gap:8px;flex-wrap:wrap">' +
              '<button type="button" class="btn btn-secondary btn-sm" id="applyZhPresetBtn">' + esc(t('填入中文预设', 'Load Chinese Preset')) + '</button>' +
              '<button type="button" class="btn btn-secondary btn-sm" id="applyEnPresetBtn">' + esc(t('填入英文预设', 'Load English Preset')) + '</button>' +
              '<button type="button" class="btn btn-secondary btn-sm" id="restorePrevPromptBtn"' + (detail && detail.previous ? '' : ' disabled') + '>' + esc(t('回滚上一版', 'Restore Previous')) + '</button>' +
              '<button type="button" class="btn btn-secondary btn-sm" id="restoreOrigPromptBtn"' + (detail && detail.modified ? '' : ' disabled') + '>' + esc(t('恢复默认', 'Restore Default')) + '</button>' +
              '</div>' +
              '<button type="button" class="btn btn-primary btn-sm" id="savePromptOverrideBtn">' + esc(t('保存覆盖', 'Save Override')) + '</button>' +
              '</div>' +
              '</div>';
          }
          return (
            '<div class="card-flush" style="margin-bottom:16px" id="systemPromptsCard">' +
            '<div class="row" style="padding:14px 18px;justify-content:space-between;gap:12px;flex-wrap:wrap;align-items:center">' +
            '<div style="flex:1;min-width:240px"><strong style="font-size:14px">' + esc(t('系统基础提示词', 'Base System Prompts')) + '</strong>' + badges +
            '<div style="font-size:12px;color:var(--text-muted);margin-top:2px">' + esc(t('支持切换官方精简中/英文预设或自定义覆盖，覆盖按角色稳定保存，版本升级不丢失。', 'Switch between compact English and Simplified Chinese official presets or customize per role; overrides survive upgrades.')) + '</div></div>' +
            '<div class="row" style="gap:10px;align-items:center">' +
            '<select id="promptLocaleSelect" class="select" data-select-compact="1" style="min-width:210px">' +
            '<option value="en"' + (pLocale === 'en' ? ' selected' : '') + '>' + esc(t('英文（默认精简版）', 'English (Compact Default)')) + '</option>' +
            '<option value="zh"' + (pLocale === 'zh' ? ' selected' : '') + '>' + esc(t('简体中文（官方精简版）', 'Simplified Chinese (Compact)')) + '</option>' +
            '</select>' +
            '<button type="button" class="btn btn-secondary btn-sm" id="togglePromptEditorBtn">' + esc(editorOpen ? t('收起编辑', 'Hide Editor') : t('编辑提示词', 'Edit Prompts')) + '</button>' +
            '</div>' +
            '</div>' +
            editorHtml +
            '</div>'
          );
        })() +

        (function () {
          var ar = cfg.adaptiveRouting || {};
          var arEnabled = Boolean(ar.enabled);
          var arModel = ar.classifierModel || '';
          var arTiers = ar.tiers || {};
          var allProfs = (cfg && cfg.profiles) || [];
          var syncedMap = state.syncedCatalogs || (state.modelResp && state.modelResp.syncedCatalogs) || {};
          var dlSeen = {};
          var dlOpts = [];
          Object.keys(syncedMap).forEach(function (pid) {
            var entry = syncedMap[pid];
            var models = (entry && Array.isArray(entry.models)) ? entry.models : [];
            models.forEach(function (m) {
              if (m && m.modality === 'decision' && !dlSeen[m.id]) {
                dlSeen[m.id] = true;
                dlOpts.push({ value: pid + '/' + m.id, label: (m.displayName || m.id) + ' (decision)' });
              }
            });
          });
          allProfs.forEach(function (pr) {
            if (!dlSeen[pr.id]) {
              dlSeen[pr.id] = true;
              dlOpts.push({ value: pr.id, label: pr.name + ' (' + pr.model + ')' });
            }
          });
          var tierDefs = [
            { key: 'simple', zh: '简单任务', en: 'Simple' },
            { key: 'medium', zh: '中等任务', en: 'Medium' },
            { key: 'complex', zh: '复杂任务', en: 'Complex' }
          ];
          var tierRowsHtml = tierDefs.map(function (td) {
            var curTier = arTiers[td.key] || { profileId: '', effort: 'auto' };
            var profOpts = '<option value="">' + esc(t('沿用默认路由', 'Inherit default')) + '</option>' +
              allProfs.map(function (pr) {
                return '<option value="' + esc(pr.id) + '"' + (curTier.profileId === pr.id ? ' selected' : '') + '>' + esc(pr.name + ' (' + pr.model + ')') + '</option>';
              }).join('');
            return (
              '<div class="row" style="gap:8px;align-items:center;flex-wrap:wrap">' +
              '<span style="min-width:86px;font-size:12.5px;font-weight:600;color:var(--text-secondary)">' + esc(t(td.zh, td.en)) + '</span>' +
              '<select class="select" style="flex:1;min-width:180px;height:32px;font-size:12px" data-adaptive-tier-profile="' + esc(td.key) + '">' + profOpts + '</select>' +
              '<select class="select" data-select-compact="1" style="width:108px;flex-shrink:0" data-adaptive-tier-effort="' + esc(td.key) + '">' + effortOpts(curTier.effort || 'auto', curTier.profileId || defRoute.profileId) + '</select>' +
              '</div>'
            );
          }).join('');
          return (
            '<div class="card-flush" style="margin-bottom:16px" id="adaptiveRoutingCard">' +
            '<div class="row" style="padding:14px 18px;border-bottom:1px solid var(--border-subtle);justify-content:space-between;gap:12px;flex-wrap:wrap">' +
            '<div><strong style="font-size:14px">' + esc(t('工作子线程智能选模', 'Worker Sub-Thread Adaptive Routing')) + '</strong><div style="font-size:12px;color:var(--text-muted);margin-top:2px">' + esc(t('主对话线程保持模型固定以保护 KV 缓存与人格稳定性；仅在派发后台或委派子线程时调用可选决策模型（如 JEV）选择合适模型档位（超时或失败自动回退默认路由）', 'Keeps the main conversation thread pinned for KV cache and persona stability; selects a model tier when launching background/delegated workers via an optional decision model such as JEV (fail-safe fallback to default route)')) + '</div></div>' +
            '<div class="row" style="gap:10px;align-items:center">' +
            switchRowHtml('adaptiveRoutingEnabled', arEnabled, esc(t('启用', 'Enabled')), '', { inline: true }) +
            '<button type="button" class="btn btn-secondary btn-sm" id="saveAdaptiveRoutingBtn">' + esc(t('保存', 'Save')) + '</button>' +
            '</div>' +
            '</div>' +
            '<div style="padding:14px 18px;display:flex;flex-direction:column;gap:10px">' +
            '<div class="row" style="gap:8px;align-items:center;flex-wrap:wrap">' +
            '<span style="min-width:86px;font-size:12.5px;font-weight:600;color:var(--text-secondary)">' + esc(t('分类模型', 'Classifier')) + '</span>' +
            '<input class="input mono" id="adaptiveClassifierModel" data-rok-combo="1" data-rok-combo-options="' + esc(JSON.stringify(dlOpts)) + '" style="flex:1;min-width:220px;height:32px;font-size:12px" placeholder="' + esc(t('如 gemini-decision-1 或 profileId / providerId/modelId', 'e.g. gemini-decision-1, profileId, or providerId/modelId')) + '" value="' + esc(arModel) + '" />' +
            '</div>' +
            tierRowsHtml +
            '</div>' +
            '</div>'
          );
        })() +

        (function () {
          var cd = globalCompactionDefaults();
          var cdMode = cd.mode === 'manual' ? 'manual' : 'auto';
          var cdThr = typeof cd.thresholdTokens === 'number' ? String(cd.thresholdTokens) : '';
          var inheritCount = ((cfg && cfg.profiles) || []).filter(function (p) { return contextModeOf(p) === 'inherit'; }).length;
          return (
            '<div class="card-flush" style="margin-bottom:16px" id="compactionDefaultsCard">' +
            '<div class="row" style="padding:14px 18px;border-bottom:1px solid var(--border-subtle);justify-content:space-between;gap:12px;flex-wrap:wrap">' +
            '<div><strong style="font-size:14px">' + esc(t('压缩默认设置', 'Compaction Defaults')) + '</strong>' +
            '<div style="font-size:12px;color:var(--text-muted);margin-top:2px">' + esc(t('压缩模式选「继承全局」的模型（当前 ' + inheritCount + ' 个）按这里的设置工作；模型自己选了自动/手动的以模型为准。', 'Models whose context mode is "inherit" (' + inheritCount + ' now) follow these settings; models set to auto/manual keep their own.')) + '</div></div>' +
            '<div class="row" style="gap:10px;align-items:center">' +
            '<button type="button" class="btn btn-secondary btn-sm" id="saveCompactionDefaultsBtn">' + esc(t('保存', 'Save')) + '</button>' +
            '</div>' +
            '</div>' +
            '<div style="padding:14px 18px;display:flex;flex-direction:column;gap:10px">' +
            '<div class="row" style="gap:8px;align-items:center;flex-wrap:wrap">' +
            '<span style="min-width:86px;font-size:12.5px;font-weight:600;color:var(--text-secondary)">' + esc(t('压缩模式', 'Mode')) + '</span>' +
            '<select class="select" data-select-compact="1" id="compactionDefaultsMode" style="width:132px;flex-shrink:0">' +
            '<option value="auto"' + (cdMode === 'auto' ? ' selected' : '') + '>' + esc(t('自动', 'auto')) + '</option>' +
            '<option value="manual"' + (cdMode === 'manual' ? ' selected' : '') + '>' + esc(t('手动', 'manual')) + '</option>' +
            '</select>' +
            '<span style="font-size:11.5px;color:var(--text-muted)">' + esc(t('自动 = 到阈值触发压缩；手动 = 不自动压缩', 'auto = compact at the threshold; manual = never compact automatically')) + '</span>' +
            '</div>' +
            '<div class="row" style="gap:8px;align-items:center;flex-wrap:wrap">' +
            '<span style="min-width:86px;font-size:12.5px;font-weight:600;color:var(--text-secondary)">' + esc(t('全局阈值', 'Threshold')) + '</span>' +
            '<input class="input mono" id="compactionDefaultsThreshold" style="width:180px;height:32px;font-size:12px" placeholder="' + esc(t('96k / 400k，留空按模型自动算', '96k / 400k; empty = derived per model')) + '" value="' + esc(cdThr) + '" />' +
            '<span style="font-size:11.5px;color:var(--text-muted)">' + esc(t('自动模式下生效；留空 = 不设全局阈值', 'Applies in auto mode; empty = no global threshold')) + '</span>' +
            '</div>' +
            '<div id="compactionDefaultsHint" style="font-size:11.5px;color:var(--text-muted)">' + compactionDefaultsHintHtml(cdMode, cdThr) + '</div>' +
            '</div>' +
            '</div>'
          );
        })() +

        botRoutesCardHtml +

        '<div class="route-log-bar">' +
        '<span class="section-title">' + esc(t('路由日志', 'Routing Log')) + '</span>' +
        '<button type="button" class="btn btn-secondary btn-sm" style="gap:5px" id="toggleRoutingLogBtn"><span>' + esc(state.routingLogOpen ? t('收起日志', 'Collapse Log') : t('展开日志', 'Show Routing Log')) + '</span>' + (state.routingLogOpen ? CHEV_UP_SVG : CHEV_DOWN_SVG) + '</button>' +
        '</div>' +
        (state.routingLogOpen
          ? '<div class="card-flush table-wrap" style="margin-top:10px"><table><thead><tr><th>' + esc(t('时间', 'Time')) + '</th><th>Bot</th><th>' + esc(t('场景', 'Scenario')) + '</th><th>' + esc(t('模型', 'Model')) + '</th><th>' + esc(t('尝试', 'Attempt')) + '</th><th>' + esc(t('状态', 'Status')) + '</th></tr></thead><tbody>' + (logRows || '<tr><td colspan="6" style="color:var(--text-muted)">' + esc(t('暂无路由记录', 'No routing logs yet')) + '</td></tr>') + '</tbody></table></div>'
          : '');
    } else if (state.modelsSubTab === 'plugins') {
      var instList = state.installedProviderPlugins || [];
      var mktList = state.providerPluginMarketplace || [];
      var magpieInst = state.magpieInstalledPlugins || [];
      var magpieMkt = state.magpieMarketplace || [];

      var magpieInstCardsHtml = magpieInst.map(function (mp) {
        var provs = Array.isArray(mp.providers) ? mp.providers : [];
        var primaryProv = provs[0] || null;
        var iconKey = (primaryProv && primaryProv.iconKey) || resolveModelBrandKey(mp.packageName || '', '', '');
        var iconSvg = (primaryProv && primaryProv.iconSvg) || '';
        var provBtns = provs.map(function (pv) {
          return '<button type="button" class="btn btn-secondary btn-xs" data-magpie-auth-start="' + esc(pv.providerId) + '" data-magpie-auth-name="' + esc(pv.name || pv.providerId) + '">' + esc(provs.length > 1 ? pv.name : t('登录 / 接入', 'Sign in')) + '</button>';
        }).join('');
        var provTags = provs.map(function (pv) {
          return '<span class="badge mono">' + esc(pv.providerId) + '</span>';
        }).join('');
        return (
          '<div class="mq-plugin-card">' +
          '<div class="row" style="gap:8px;align-items:center">' +
          renderProviderIcon(iconKey, 18, iconSvg) +
          '<strong style="font-size:13.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc((primaryProv && primaryProv.name) || mp.packageName) + '</strong>' +
          '<span class="mq-plugin-badge-magpie">Magpie</span>' +
          '<span class="badge">v' + esc(mp.version || '0.0.0') + '</span>' +
          '<span class="spacer"></span>' +
          switchHtml('', mp.enabled !== false, 'data-toggle-magpie-plugin="' + esc(mp.packageName) + '"') +
          '</div>' +
          '<div class="mq-plugin-pkg" title="' + esc(mp.packageName) + '">' + esc(mp.packageName) + '</div>' +
          (provTags ? '<div class="mq-plugin-providers">' + provTags + '</div>' : '') +
          (mp.loadError ? '<div style="font-size:11px;color:var(--danger)">' + esc(mp.loadError) + '</div>' : '') +
          '<div class="row" style="gap:6px;margin-top:auto;padding-top:4px;flex-wrap:wrap">' +
          provBtns +
          '<span class="spacer"></span>' +
          '<button type="button" class="btn btn-ghost btn-xs" style="color:var(--danger)" data-del-magpie-plugin="' + esc(mp.packageName) + '">' + esc(t('卸载', 'Remove')) + '</button>' +
          '</div>' +
          '</div>'
        );
      }).join('');

      var magpieMktCardsHtml = magpieMkt.map(function (mm) {
        var riskHtml = mm.riskNotice
          ? '<span class="mq-risk-pill"><span class="mq-risk-dot"></span>' + esc(t(mm.riskNotice, 'Ban risk')) + '</span>'
          : '';
        var freeHtml = mm.freeTier
          ? '<span class="mq-free-tag">' + esc(t('免费', 'Free')) + '</span>'
          : '';
        var builtinHtml = mm.builtinAvailable
          ? '<span class="badge badge-info">' + esc(t('已内置', 'Built-in')) + '</span>'
          : '';
        var firstProvId = (mm.providers && mm.providers[0]) || '';
        return (
          '<div class="mq-plugin-card">' +
          '<div class="row" style="gap:8px;align-items:center">' +
          renderProviderIcon(mm.iconKey || firstProvId, 18) +
          '<strong style="font-size:13.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(t(mm.nameZh || mm.name, mm.name)) + '</strong>' +
          freeHtml + builtinHtml + riskHtml +
          '<span class="spacer"></span>' +
          (mm.installed
            ? '<span class="badge badge-success">' + esc(t('已安装', 'Installed')) + '</span>'
            : '<button type="button" class="btn btn-secondary btn-xs" data-install-magpie-pkg="' + esc(mm.package) + '">' + esc(t('安装', 'Install')) + '</button>') +
          '</div>' +
          '<div style="font-size:11.5px;color:var(--text-secondary)">' + esc(t(mm.descriptionZh || mm.description || '', mm.description || '')) + '</div>' +
          '<div class="mq-plugin-pkg" title="' + esc(mm.package) + '">' + esc(mm.package) + '</div>' +
          '<div class="row" style="gap:5px;margin-top:auto;padding-top:4px;flex-wrap:wrap">' +
          (mm.providers || []).slice(0, 3).map(function (pvId) {
            return '<span class="badge mono" style="font-size:10.5px">' + esc(pvId) + '</span>';
          }).join('') +
          (mm.installed && firstProvId
            ? '<span class="spacer"></span><button type="button" class="btn btn-secondary btn-xs" data-magpie-auth-start="' + esc(firstProvId) + '" data-magpie-auth-name="' + esc(t(mm.nameZh || mm.name, mm.name)) + '">' + esc(t('登录 / 接入', 'Sign in')) + '</button>'
            : '') +
          '</div>' +
          '</div>'
        );
      }).join('');

      var instCardsHtml = instList.map(function (ip) {
        var m = ip.manifest || {};
        var isOAuth = m.authType === 'oauth';
        return (
          '<div class="mq-plugin-card">' +
          '<div class="row" style="gap:8px;align-items:center">' +
          renderProviderIcon(m.iconKey || m.id, 18, m.iconSvg || '') +
          '<strong style="font-size:13.5px">' + esc(t(m.nameZh || m.name, m.name)) + '</strong>' +
          '<span class="badge">v' + esc(m.version || '1.0.0') + '</span>' +
          '<span class="spacer"></span>' +
          switchHtml('', ip.enabled !== false, 'data-toggle-prov-plugin="' + esc(m.id) + '"') +
          '</div>' +
          '<div style="font-size:11.5px;color:var(--text-secondary)">' + esc(t(m.descriptionZh || m.description || '', m.description || '')) + '</div>' +
          '<div class="row" style="gap:6px;margin-top:auto;padding-top:4px">' +
          '<span class="badge">' + esc(isOAuth ? 'OAuth' : (m.authType === 'none' ? t('免 Key', 'No Key') : 'API Key')) + '</span>' +
          '<span class="badge mono">' + esc(m.apiFormat || 'openai') + '</span>' +
          '<span class="spacer"></span>' +
          (isOAuth
            ? '<button type="button" class="btn btn-secondary btn-xs" data-oauth-start="' + esc(m.id) + '">' + esc(t('授权', 'Sign in')) + '</button>'
            : '<button type="button" class="btn btn-secondary btn-xs" data-quick-provider="' + esc(m.id) + '">' + esc(t('接入', 'Connect')) + '</button>') +
          '<button type="button" class="btn btn-ghost btn-xs" style="color:var(--danger)" data-del-prov-plugin="' + esc(m.id) + '">' + esc(t('卸载', 'Remove')) + '</button>' +
          '</div>' +
          '</div>'
        );
      }).join('');

      var mktCardsHtml = mktList.map(function (mp) {
        var riskHtml = mp.riskNotice
          ? '<span class="mq-risk-pill"><span class="mq-risk-dot"></span>' + esc(t(mp.riskNotice, 'Ban risk')) + '</span>'
          : '';
        return (
          '<div class="mq-plugin-card">' +
          '<div class="row" style="gap:8px;align-items:center">' +
          renderProviderIcon(mp.iconKey || mp.id, 18, mp.iconSvg || '') +
          '<strong style="font-size:13.5px">' + esc(t(mp.nameZh || mp.name, mp.name)) + '</strong>' +
          riskHtml +
          '<span class="spacer"></span>' +
          (mp.installed
            ? '<span class="badge badge-success">' + esc(t('已安装', 'Installed')) + '</span>'
            : '<button type="button" class="btn btn-secondary btn-xs" data-install-prov-plugin="' + esc(mp.id) + '">' + esc(t('安装', 'Install')) + '</button>') +
          '</div>' +
          '<div style="font-size:11.5px;color:var(--text-secondary)">' + esc(t(mp.descriptionZh || mp.description || '', mp.description || '')) + '</div>' +
          '<div class="row" style="gap:6px;margin-top:auto;padding-top:4px;font-size:11px;color:var(--text-muted)">' +
          '<span class="badge">' + esc(mp.authType === 'oauth' ? 'OAuth' : (mp.authType === 'none' ? t('免 Key', 'No Key') : 'API Key')) + '</span>' +
          '<span class="mono" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(mp.baseUrl || '') + '</span>' +
          '</div>' +
          '</div>'
        );
      }).join('');

      var allInstalledHtml = magpieInstCardsHtml + instCardsHtml;
      var totalInstalled = magpieInst.length + instList.length;

      bodyHtml =
        '<div class="mq-magpie-install-bar">' +
        '<input class="input mono" id="magpiePkgSpecInput" style="flex:1;min-width:220px;height:34px;font-size:12.5px" placeholder="' + esc(t('输入 Magpie / OpenCode npm 包名，如 @magpie-community/opencode-grok-auth', 'Enter Magpie / OpenCode npm package, e.g. @magpie-community/opencode-grok-auth')) + '" />' +
        '<button type="button" class="btn btn-sm" id="installMagpiePkgBtn">' + esc(t('安装 Magpie 插件', 'Install Magpie Plugin')) + '</button>' +
        '<button type="button" class="btn btn-secondary btn-sm" id="addCustomProvPluginBtn">+ ' + esc(t('JSON / URL 插件', 'JSON / URL Plugin')) + '</button>' +
        '</div>' +

        '<div class="mq-section-header">' +
        '<div class="mq-section-title-inline"><strong>' + esc(t('已安装插件', 'Installed Plugins')) + '</strong><span class="badge badge-info">' + totalInstalled + '</span></div>' +
        '</div>' +
        (allInstalledHtml
          ? '<div class="mq-plugin-grid" style="margin-bottom:20px">' + allInstalledHtml + '</div>'
          : '<div class="card" style="margin-bottom:20px;font-size:12.5px;color:var(--text-muted);padding:14px 16px">' + esc(t('暂未安装插件。可直接在上方输入任意 @magpie-community/* 包名安装，或从下方 Magpie 官方市场一键安装。', 'No plugins installed yet. Install any @magpie-community/* package above or pick one from the Magpie marketplace below.')) + '</div>') +

        '<div class="mq-section-header">' +
        '<div class="mq-section-title-inline"><strong>' + esc(t('Magpie 官方插件市场', 'Magpie Official Plugin Marketplace')) + '</strong><span class="mq-plugin-badge-magpie">yetone/magpie</span><span class="mq-sub-hint">' + esc(t('直接兼容 OpenCode 1.x / Magpie npm 插件', 'Directly compatible with OpenCode 1.x / Magpie npm plugins')) + '</span></div>' +
        '<button type="button" class="btn btn-secondary btn-xs" style="gap:4px" id="refreshMagpieMarketBtn">' + REFRESH_SVG + '<span>' + esc(t('刷新市场', 'Refresh')) + '</span></button>' +
        '</div>' +
        '<div class="mq-plugin-grid" style="margin-bottom:22px">' + magpieMktCardsHtml + '</div>' +

        '<div class="mq-section-header"><div class="mq-section-title-inline"><strong>' + esc(t('提供商插件市场 (声明式 API)', 'Provider Plugin Marketplace (Declarative API)')) + '</strong><span class="mq-sub-hint">' + esc(t('支持扩展更多 API / OAuth 供应商与自定义图标', 'Extend with additional API / OAuth providers and custom SVG icons')) + '</span></div></div>' +
        '<div class="mq-plugin-grid">' + mktCardsHtml + '</div>';
    } else {
      var presetsHtml = (state.modelPresets || []).map(function (pr) {
        var provId = 'prov-' + pr.id;
        var existingProv = providers.find(function (p) { return p.id === provId; });
        var connected = Boolean(existingProv && (!pr.requiresKey || existingProv.hasApiKey));
        var keyBadge = pr.requiresKey
          ? '<span class="badge">' + esc(t('需 API Key', 'API Key')) + '</span>'
          : '<span class="badge badge-success">' + esc(t('免 Key 本地', 'No Key')) + '</span>';
        var connBadge = connected
          ? '<span class="badge badge-success">' + esc(t('已接入', 'Connected')) + '</span>'
          : (pr.badge ? '<span class="badge badge-info">' + esc(pr.badge) + '</span>' : '');
        var modelChips = (pr.models || []).slice(0, 4).map(function (m) {
          return '<span class="tool-chip">' + esc(m) + '</span>';
        }).join('');
        return (
          '<div class="connector-card">' +
          '<div class="row" style="gap:10px;align-items:flex-start">' +
          renderProviderBrandTile(pr.name, pr.baseUrl, 'sm') +
          '<div style="min-width:0;flex:1">' +
          '<div class="row" style="gap:6px"><strong>' + esc(pr.name) + '</strong>' + connBadge + keyBadge + '</div>' +
          '<div class="mono" style="font-size:11.5px;color:var(--text-muted);margin-top:3px;overflow:hidden;text-overflow:ellipsis">' + esc(pr.baseUrl) + '</div>' +
          '</div>' +
          '</div>' +
          '<div style="font-size:12px;color:var(--text-secondary)">' + esc(t(pr.descriptionZh || pr.description || '', pr.description || '')) + '</div>' +
          (modelChips ? '<div class="tool-chips">' + modelChips + '</div>' : '') +
          '<div class="row" style="margin-top:auto;padding-top:6px;justify-content:flex-end">' +
          '<button type="button" class="btn btn-secondary btn-xs" data-quick-connect-preset="' + esc(pr.id) + '">' + esc(connected ? t('配置', 'Edit') : t('接入', 'Connect')) + '</button>' +
          '</div>' +
          '</div>'
        );
      }).join('');
      bodyHtml =
        '<div class="section-head"><span class="section-title">' + esc(t('免费 / 本地模型一键接入', 'Free & Local Model Quick-Connect')) + '</span><span style="font-size:12px;color:var(--text-muted)">' + esc(t('安全追加服务与档案，不会覆盖现有默认主模型（除非勾选设为默认）', 'Safely adds providers & profiles without clobbering active defaultRoute')) + '</span></div>' +
        '<div class="connector-grid">' + (presetsHtml || '<div class="card" style="grid-column:1/-1;color:var(--text-muted)">' + esc(t('暂无预设列表', 'No presets available')) + '</div>') + '</div>';
    }

    return (
      '<section data-page="models">' +
      '<div class="page-header">' +
      '<div><h1 class="page-title">' + esc(t('模型配置', 'Models & Routing')) + '</h1><p class="page-sub">' + esc(t('统一管理服务商通道、OAuth 账号、模型档案测试与场景/Bot 路由', 'Manage providers, OAuth accounts, connectivity tests & scenario/Bot routing')) + '</p></div>' +
      '<div class="row" style="gap:8px">' +
      '<button type="button" class="btn btn-secondary btn-sm" id="syncPricingCatalogBtn" title="' + esc((resp.pricingCatalogMeta && resp.pricingCatalogMeta.cacheReady) ? ('models.dev: ' + resp.pricingCatalogMeta.modelCount + ' models') : t('从 models.dev 拉取最新模型价格与上下文规格', 'Sync pricing & context specs from models.dev')) + '">' + esc(t('同步参考价格', 'Sync Prices')) + '</button>' +
      '<button type="button" class="btn btn-secondary btn-sm" id="reloadModelsBtn">' + esc(t('重载', 'Reload')) + '</button>' +
      '<button type="button" class="btn btn-sm" id="addProviderBtn">+ ' + esc(t('添加', 'Add')) + '</button>' +
      '</div>' +
      '</div>' +
      heroHtml +
      subTabsHtml +
      bodyHtml +
      '</section>'
    );
  }

`;
