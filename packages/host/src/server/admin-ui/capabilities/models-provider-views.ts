export const ADMIN_UI_CAP_MODELS_PROVIDER_VIEWS_JS = `
  function renderProviderModelsParts(p, cfg, defRoute) {
    var profiles = (cfg && cfg.profiles) || [];
    var mc = state.mediaConfig || {};
    var filters = state.providerFilters || {};
    var profListOpenMap = state.providerProfListOpen || {};
    var searchMap = state.providerModelSearches || {};
    var modelLimitMap = state.providerModelLimit || {};
    var mediaLimitMap = state.providerMediaLimit || {};
    var lastTestMap = state.providerLastTestResult || {};
    var isOR = isUiOpenRouterProvider(p);

    var catByMod = getProviderCatalogByModality(p.id, cfg);
    var provProfiles = catByMod.provProfiles;
    var profileByModel = {};
    provProfiles.forEach(function (pr) { profileByModel[pr.model] = pr; });
    var chatModels = catByMod.chat;
    var decisionModels = catByMod.decision || [];
    var imageModels = catByMod.image;
    var videoModels = catByMod.video;
    var ttsModels = catByMod.tts;
    var sttModels = catByMod.stt;
    var rtModels = catByMod.realtime;

    var curFilter = filters[p.id] || 'provider';
    var modelSearchQ = String(searchMap[p.id] || '').trim().toLowerCase();
    var allModalitiesList = chatModels.concat(decisionModels, imageModels, videoModels, ttsModels, sttModels, rtModels);
    var totalAllCount = allModalitiesList.length;
    var totalFreeCount = allModalitiesList.filter(isUiModelFree).length;
    var isFilterActive = Boolean(modelSearchQ || curFilter === 'free' || curFilter === 'selected');

    var visibleChatModels = filterProviderModelsList(chatModels, {
      filter: curFilter,
      searchQ: modelSearchQ,
      modality: 'chat',
      isSelectedFn: function (m) { return Boolean(profileByModel[m.id]); }
    });

    var baseLimit = modelSearchQ ? 48 : (isOR ? 18 : 28);
    var customLimit = Number(modelLimitMap[p.id] || 0);
    var limit = customLimit > baseLimit ? customLimit : baseLimit;
    var slicedChatModels = visibleChatModels.slice(0, limit);
    var remainingChat = visibleChatModels.length - slicedChatModels.length;

    var renderOneChatChip = function (m) {
      var pr = profileByModel[m.id];
      var isSel = Boolean(pr);
      var isDef = pr && defRoute && defRoute.profileId === pr.id;
      var cls = 'mq-model-chip' + (isDef ? ' is-default' : (isSel ? ' selected' : ''));
      var ctxLabel = fmtShortCtx(m.contextWindowTokens || (pr && pr.contextWindowTokens) || 0);
      var isFreeChip = isUiModelFree(m);
      var chipPricing = getUiModelPricing(m, pr);
      var priceLbl = (!isFreeChip && chipPricing) ? fmtPriceShort(chipPricing) : '';
      var disp = m.displayName || m.id;
      var tip = m.id + (ctxLabel ? (' · ' + ctxLabel) : '') + (chipPricing ? (' · ' + fmtPriceTooltip(chipPricing)) : '') + (m.efforts && m.efforts.length ? (' · ' + m.efforts.join('/')) : '');
      return (
        '<span class="' + cls + '" style="height:auto;min-height:27px;padding:3px 9px;gap:5px" title="' + esc(tip) + '" data-toggle-model-chip="' + esc(p.id) + '" data-model-id="' + esc(m.id) + '" data-model-name="' + esc(disp) + '" data-model-ctx="' + esc(String(m.contextWindowTokens || 128000)) + '">' +
        ((isDef || isSel) ? '&#10003;' : '') +
        '<span>' + esc(disp) + '</span>' +
        (disp !== m.id && isOR ? '<span class="mq-chip-id">' + esc(m.id) + '</span>' : '') +
        (isFreeChip ? '<span class="mq-chip-free">' + esc(t('免费', 'Free')) + '</span>' : '') +
        (priceLbl ? '<span class="mq-chip-price">' + esc(priceLbl) + '</span>' : '') +
        (ctxLabel ? '<span class="mq-chip-ctx">' + esc(ctxLabel) + '</span>' : '') +
        '<button type="button" class="mq-chip-star" data-apply-default="' + esc(p.id) + '" data-apply-target="chat" data-apply-model="' + esc(m.id) + '" data-apply-name="' + esc(disp) + '" title="' + esc(t('设为默认对话模型', 'Set as default chat model')) + '">' + (isDef ? '&#9733;' : '&#9734;') + '</button>' +
        '</span>'
      );
    };

    var chatChipsHtml = '';
    if (slicedChatModels.length === 0) {
      chatChipsHtml = '<span style="font-size:12px;color:var(--text-muted)">' + esc(isFilterActive ? t('当前筛选下无匹配对话模型', 'No matching chat models') : t('暂无语言模型，点击下方「重新获取模型」。', 'No chat models yet. Click Refetch models below.')) + '</span>';
    } else if (isOR) {
      var groupMap = {};
      var groupOrder = [];
      slicedChatModels.forEach(function (m) {
        var g = resolveUiVendorGroup(m);
        if (!groupMap[g]) {
          groupMap[g] = [];
          groupOrder.push(g);
        }
        groupMap[g].push(m);
      });
      var otherLabel = t('其他', 'Other');
      var otherIdx = groupOrder.indexOf(otherLabel);
      if (otherIdx !== -1) {
        groupOrder.splice(otherIdx, 1);
        groupOrder.push(otherLabel);
      }
      chatChipsHtml = groupOrder.map(function (gName) {
        return (
          '<div class="mq-vendor-group">' +
          '<div class="mq-vendor-group-label">' + esc(gName) + '</div>' +
          '<div class="mq-model-grid">' + groupMap[gName].map(renderOneChatChip).join('') + '</div>' +
          '</div>'
        );
      }).join('');
    } else {
      chatChipsHtml = '<div class="mq-model-grid">' + slicedChatModels.map(renderOneChatChip).join('') + '</div>';
    }

    var expandBtns = [];
    if (remainingChat > 0) {
      expandBtns.push(
        '<button type="button" class="mq-expand-btn" data-expand-more-models="' + esc(p.id) + '" data-base-limit="' + baseLimit + '">' +
        '<span>' + esc(t('展开更多（还有 ' + remainingChat + ' 个）', 'Show more (' + remainingChat + ' left)')) + '</span>' +
        CHEV_DOWN_SVG +
        '</button>'
      );
      expandBtns.push(
        '<button type="button" class="mq-expand-btn" data-expand-all-models="' + esc(p.id) + '" data-total-count="' + visibleChatModels.length + '">' +
        '<span>' + esc(t('显示全部 (' + visibleChatModels.length + ')', 'Show all (' + visibleChatModels.length + ')')) + '</span>' +
        '</button>'
      );
    }
    if (limit > baseLimit && visibleChatModels.length > baseLimit) {
      expandBtns.push(
        '<button type="button" class="mq-expand-btn" data-collapse-models="' + esc(p.id) + '">' +
        '<span>' + esc(t('收起列表', 'Collapse list')) + '</span>' +
        CHEV_UP_SVG +
        '</button>'
      );
    }
    var expandChatBtnHtml = expandBtns.length > 0 ? '<div class="mq-expand-row" style="gap:8px;flex-wrap:wrap">' + expandBtns.join('') + '</div>' : '';

    var firstProvProf = provProfiles[0] || null;
    var inlineTestRes = lastTestMap[p.id] || (firstProvProf ? state.profileTestResults[firstProvProf.id] : null);
    var inlineTestBannerHtml = '';
    if (inlineTestRes) {
      inlineTestBannerHtml = inlineTestRes.ok
        ? '<div class="mq-test-inline-banner is-ok"><span class="badge badge-success">' + esc(String(inlineTestRes.latencyMs || 0)) + 'ms</span><span>' + esc((inlineTestRes.model ? (inlineTestRes.model + ' · ') : '') + String(inlineTestRes.replyPreview || inlineTestRes.reply || 'OK').slice(0, 120)) + '</span></div>'
        : '<div class="mq-test-inline-banner is-err"><span class="badge badge-danger">' + esc(t('测试失败', 'Failed')) + '</span><span>' + esc((inlineTestRes.model ? (inlineTestRes.model + ': ') : '') + String(inlineTestRes.error || inlineTestRes.message || 'Error').slice(0, 220)) + '</span></div>';
    }

    var renderMediaChipsRow = function (label, target, items, curSec, addLabel, forceShow) {
      var allItems = items || [];
      if (allItems.length === 0 && (!forceShow || isFilterActive)) return '';
      var enabledIds = getProviderMediaEnabledIds(p, target, allItems, curSec);
      var enabledSet = {};
      enabledIds.forEach(function (sid) { enabledSet[sid] = true; });
      var filteredItems = filterProviderModelsList(allItems, {
        filter: curFilter,
        searchQ: modelSearchQ,
        modality: target,
        isSelectedFn: function (m) { return Boolean(enabledSet[m.id]); }
      });
      if (isFilterActive && filteredItems.length === 0) return '';

      var mExpKey = p.id + ':' + target;
      var mBaseLimit = 18;
      var mCustomLimit = Number(mediaLimitMap[mExpKey] || 0);
      var mLimit = mCustomLimit > mBaseLimit ? mCustomLimit : mBaseLimit;
      var visibleItems = filteredItems.slice(0, mLimit);
      var mRem = filteredItems.length - visibleItems.length;
      var selectedTotalCount = allItems.filter(function (m) { return Boolean(enabledSet[m.id]); }).length;

      var chips = visibleItems.map(function (m) {
        var isBound = Boolean(curSec && curSec.enabled !== false && curSec.providerId === p.id && curSec.model === m.id);
        var isChecked = Boolean(enabledSet[m.id]);
        var isFreeM = isUiModelFree(m);
        return (
          '<span class="mq-media-chip' + (isChecked ? ' active' : '') + '" data-toggle-media-enabled="' + esc(p.id) + '" data-media-mod="' + esc(target) + '" data-model-id="' + esc(m.id) + '" title="' + esc(m.id + (isBound ? t(' · 当前默认', ' · Current default') : '')) + '">' +
          (isChecked ? '&#10003; ' : '') +
          '<span>' + esc(m.displayName || m.id) + '</span>' +
          (isFreeM ? '<span class="mq-chip-free">' + esc(t('免费', 'Free')) + '</span>' : '') +
          '<button type="button" class="mq-chip-star" data-apply-default="' + esc(p.id) + '" data-apply-target="' + esc(target) + '" data-apply-model="' + esc(m.id) + '" data-apply-name="' + esc(m.displayName || m.id) + '" title="' + esc(isBound ? t('当前默认', 'Current default') : t('设为默认 ' + label, 'Set as default ' + label)) + '">' + (isBound ? '&#9733;' : '&#9734;') + '</button>' +
          '</span>'
        );
      }).join('');
      var countHint = (filteredItems.length !== allItems.length)
        ? t('匹配 ' + filteredItems.length + ' / ' + allItems.length + ' · 已选 ' + selectedTotalCount, 'Showing ' + filteredItems.length + '/' + allItems.length + ' · ' + selectedTotalCount + ' selected')
        : t('已选 ' + selectedTotalCount + ' / ' + allItems.length, selectedTotalCount + '/' + allItems.length + ' selected');
      var headerBtns = (filteredItems.length > 0)
        ? '<div class="row" style="gap:6px;margin-bottom:4px">' +
          '<button type="button" class="btn btn-secondary btn-xs" data-media-select-all="' + esc(p.id) + '" data-media-mod="' + esc(target) + '">' + esc(t('全选', 'Select all')) + '</button>' +
          '<button type="button" class="btn btn-secondary btn-xs" data-media-clear-all="' + esc(p.id) + '" data-media-mod="' + esc(target) + '">' + esc(t('全不选', 'Clear')) + '</button>' +
          '<span style="font-size:11px;color:var(--text-muted)">' + esc(countHint) + '</span>' +
          '</div>'
        : '';
      var mExpBtns = [];
      if (mRem > 0) {
        mExpBtns.push('<button type="button" class="mq-expand-btn" data-toggle-media-expand="' + esc(mExpKey) + '" data-media-next-limit="' + (mLimit + 48) + '"><span>' + esc(t('展开更多（还有 ' + mRem + ' 个）', 'Show more (' + mRem + ' left)')) + '</span>' + CHEV_DOWN_SVG + '</button>');
      }
      if (mLimit > mBaseLimit && filteredItems.length > mBaseLimit) {
        mExpBtns.push('<button type="button" class="mq-expand-btn" data-toggle-media-expand="' + esc(mExpKey) + '" data-media-next-limit="0"><span>' + esc(t('收起', 'Collapse')) + '</span>' + CHEV_UP_SVG + '</button>');
      }
      var expBtn = mExpBtns.length > 0 ? '<div class="mq-expand-row" style="gap:8px">' + mExpBtns.join('') + '</div>' : '';
      return (
        '<div class="mq-section-row">' +
        '<div class="mq-section-label">' + esc(label) + '</div>' +
        '<div class="mq-section-content">' +
        headerBtns +
        '<div class="mq-model-grid">' +
        chips +
        '<button type="button" class="mq-model-chip" data-add-custom-modality="' + esc(p.id) + '" data-modality="' + esc(target) + '">+ ' + esc(addLabel) + '</button>' +
        '</div>' +
        expBtn +
        '</div>' +
        '</div>'
      );
    };

    var decisionHtml = (function () {
      var filteredDecision = filterProviderModelsList(decisionModels, {
        filter: curFilter,
        searchQ: modelSearchQ,
        modality: 'decision',
        isSelectedFn: function (m) { return Boolean(profileByModel[m.id]); }
      });
      if (decisionModels.length === 0 || (isFilterActive && filteredDecision.length === 0)) return '';
      var gateProfId = (cfg && cfg.scenarioRoutes && cfg.scenarioRoutes.decisionGate) ? cfg.scenarioRoutes.decisionGate.profileId : '';
      var dChips = filteredDecision.map(function (m) {
        var pr = profileByModel[m.id];
        var isSel = Boolean(pr);
        var isGate = Boolean(pr && gateProfId && pr.id === gateProfId);
        var disp = m.displayName || m.id;
        var cls = 'mq-model-chip' + (isSel ? ' selected' : '') + (isGate ? ' default-active' : '');
        return (
          '<span class="' + cls + '" style="height:auto;min-height:27px;padding:3px 9px;gap:5px" title="' + esc(m.id) + '" data-toggle-model-chip="' + esc(p.id) + '" data-model-id="' + esc(m.id) + '" data-model-name="' + esc(disp) + '" data-model-ctx="' + esc(String(m.contextWindowTokens || 128000)) + '">' +
          (isSel ? '&#10003;' : '') +
          '<span>' + esc(disp) + '</span>' +
          '<span class="badge badge-info" style="font-size:9.5px;padding:1px 5px">DECISION</span>' +
          '<button type="button" class="mq-chip-star" data-apply-default="' + esc(p.id) + '" data-apply-target="decision" data-apply-model="' + esc(m.id) + '" data-apply-name="' + esc(disp) + '" title="' + esc(isGate ? t('当前快速决策门控', 'Current Decision Gate') : t('设为快速决策门控 (decisionGate)', 'Set as Decision Gate')) + '">' + (isGate ? '&#9733;' : '&#9734;') + '</button>' +
          '</span>'
        );
      }).join('');
      return (
        '<div class="mq-section-row">' +
        '<div class="mq-section-label">' + esc(t('决策 / 审核模型', 'Decision / Guardrail')) + '</div>' +
        '<div class="mq-section-content">' +
        '<div class="mq-model-grid">' +
        dChips +
        '<button type="button" class="mq-model-chip" data-add-custom-modality="' + esc(p.id) + '" data-modality="decision">+ ' + esc(t('添加决策模型', 'Add decision model')) + '</button>' +
        '</div>' +
        '</div>' +
        '</div>'
      );
    })();

    var isProfListOpen = Boolean(profListOpenMap[p.id]);
    var profilesCollapseHtml = isProfListOpen
      ? '<div class="mq-profiles-collapse">' + provProfiles.map(function (pr) { return renderProviderProfileRowHtml(pr, profiles, defRoute); }).join('') + '</div>'
      : '';

    var extraModsHtml =
      decisionHtml +
      renderMediaChipsRow(t('图像模型', 'Image'), 'image', imageModels, mc.imageGen, t('自定义图像模型', 'Add image model'), true) +
      renderMediaChipsRow(t('视频模型', 'Video'), 'video', videoModels, mc.videoGen, t('自定义视频模型', 'Add video model'), isOR) +
      renderMediaChipsRow(t('语音合成', 'TTS'), 'tts', ttsModels, mc.tts, t('自定义 TTS 模型', 'Add TTS model'), isOR) +
      renderMediaChipsRow(t('语音识别', 'STT'), 'stt', sttModels, mc.stt, t('自定义 STT 模型', 'Add STT model'), isOR) +
      renderMediaChipsRow(t('实时语音', 'Realtime'), 'realtime', rtModels, mc.realtimeVoice, t('自定义实时模型', 'Add realtime model'), false);

    return {
      chatSectionHtml: '<div id="provChatModelsArea_' + esc(p.id) + '">' + chatChipsHtml + expandChatBtnHtml + inlineTestBannerHtml + '</div>',
      profilesCollapseHtml: profilesCollapseHtml,
      extraModsHtml: extraModsHtml,
      totalAllCount: totalAllCount,
      totalFreeCount: totalFreeCount,
      provProfiles: provProfiles,
      isProfListOpen: isProfListOpen,
      curFilter: curFilter
    };
  }

  function refreshProviderAccountsSlot(providerId) {
    var cfg = state.modelResp && state.modelResp.config;
    if (!cfg || !providerId) return;
    var p = (cfg.providers || []).find(function (x) { return x.id === providerId; });
    if (!p) return;
    var slot = document.getElementById('pdmAccountsSlot_' + providerId);
    if (!slot) return;
    slot.innerHTML = renderProviderAccountsInnerHtml(p, cfg);
    enhanceCustomSelects(slot);
  }

  function refreshProviderModelsSlot(providerId) {
    var cfg = state.modelResp && state.modelResp.config;
    if (!cfg || !providerId) return;
    var p = (cfg.providers || []).find(function (x) { return x.id === providerId; });
    if (!p) return;
    var defRoute = cfg.defaultRoute || { profileId: '', effort: 'default', fallbacks: [] };
    var parts = renderProviderModelsParts(p, cfg, defRoute);
    var mSlot = document.getElementById('pdmModelsSlot_' + providerId);
    if (mSlot) mSlot.innerHTML = parts.chatSectionHtml;
    var pSlot = document.getElementById('pdmProfilesSlot_' + providerId);
    if (pSlot) pSlot.innerHTML = parts.profilesCollapseHtml;
    var eSlot = document.getElementById('pdmExtraModsSlot_' + providerId);
    if (eSlot) eSlot.innerHTML = parts.extraModsHtml;

    var contentEl = document.getElementById('providerDetailModalContent');
    if (contentEl) {
      var filterBtns = contentEl.querySelectorAll('[data-prov-filter="' + providerId + '"]');
      for (var i = 0; i < filterBtns.length; i++) {
        var fVal = filterBtns[i].getAttribute('data-filter-val') || 'provider';
        filterBtns[i].classList.toggle('active', fVal === parts.curFilter);
        if (fVal === 'free') {
          filterBtns[i].textContent = t('仅免费', 'Free') + (parts.totalFreeCount > 0 ? (' (' + parts.totalFreeCount + ')') : '');
        } else if (fVal === 'all') {
          filterBtns[i].textContent = t('全部', 'All') + ' (' + parts.totalAllCount + ')';
        }
      }
      var toggleProfBtn = document.getElementById('pdmProfListToggle_' + providerId);
      if (toggleProfBtn) {
        toggleProfBtn.innerHTML = '<span>' + esc(parts.isProfListOpen ? t('收起设置', 'Hide Profiles') : t('模型设置', 'Model Settings')) + '</span>' + (parts.isProfListOpen ? CHEV_UP_SVG : CHEV_DOWN_SVG);
      }
      var firstProvProf = parts.provProfiles[0] || null;
      var inlineTestBtn = document.getElementById('pdmInlineTestBtn_' + providerId);
      if (inlineTestBtn) {
        if (firstProvProf) {
          inlineTestBtn.setAttribute('data-test-profile', firstProvProf.id);
          inlineTestBtn.classList.remove('hidden');
        } else {
          inlineTestBtn.removeAttribute('data-test-profile');
          inlineTestBtn.classList.add('hidden');
        }
      }
      var epTestBtn = document.getElementById('pdmEpTestBtn_' + providerId);
      if (epTestBtn) {
        if (firstProvProf) {
          epTestBtn.setAttribute('data-test-profile', firstProvProf.id);
          epTestBtn.classList.remove('hidden');
        } else {
          epTestBtn.removeAttribute('data-test-profile');
          epTestBtn.classList.add('hidden');
        }
      }
    }
  }

  function renderSingleProviderDetailHtml(p, cfg, defRoute) {
    var syncedMap = state.syncedCatalogs || (state.modelResp && state.modelResp.syncedCatalogs) || {};
    var advOpenMap = state.providerAdvOpen || {};
    var searchMap = state.providerModelSearches || {};
    var isOR = isUiOpenRouterProvider(p);
    var isDemo = p.baseUrl === 'demo://local';

    var accountsInnerHtml = renderProviderAccountsInnerHtml(p, cfg);
    var accountsSectionHtml = (!isDemo || p.authType === 'oauth')
      ? '<div class="mq-section-row">' +
        '<div class="mq-section-label">' + esc(p.authType === 'oauth' ? t('账号', 'Accounts') : t('账号', 'Account')) + '</div>' +
        '<div class="mq-section-content">' +
        '<div class="mq-accounts-box" id="pdmAccountsSlot_' + esc(p.id) + '">' +
        accountsInnerHtml +
        '</div>' +
        '</div>' +
        '</div>'
      : '';

    var catEntry = syncedMap[p.id] || { models: [], syncedAtMs: 0, source: 'fallback' };
    var parts = renderProviderModelsParts(p, cfg, defRoute);
    var curFilter = parts.curFilter;
    var totalAllCount = parts.totalAllCount;
    var totalFreeCount = parts.totalFreeCount;
    var provProfiles = parts.provProfiles;
    var isProfListOpen = parts.isProfListOpen;
    var firstProvProf = provProfiles[0] || null;

    var syncedTimeStr = catEntry.syncedAtMs ? (t('供应商列表 · ', 'Provider list · ') + fmtRelativeShort(catEntry.syncedAtMs)) : t('尚未同步', 'Not synced yet');
    var isAdvOpen = Boolean(advOpenMap[p.id]);
    var activeCtx = p.defaultContextWindowTokens || (firstProvProf && firstProvProf.contextWindowTokens) || 128000;
    var allProfs = (cfg && cfg.profiles) || [];
    var extraEps = p.extraEndpoints || {};
    var headersTxt = formatProviderHeadersText(p.headers);
    var ctxSpec = formatPerModelTokenSpec(p.defaultContextWindowTokens || 0, p.modelContextWindows);
    var maxOutSpec = formatMaxOutputSpec(p);
    var maxImgSpec = formatPerModelIntSpec(p.defaultMaxImagesPerRequest || 0, p.modelMaxImagesPerRequest);
    var sumThreshSpec = formatPerModelTokenSpec(p.defaultSummaryThresholdTokens || 0, p.modelSummaryThresholds);

    var epOpenAi = extraEps.openai || p.baseUrl;
    var epAnthropic = extraEps.anthropic || (isOR ? 'https://openrouter.ai/api' : '');
    var epVideo = extraEps.video || (isOR ? 'https://openrouter.ai/api/v1/videos' : '');
    var epTts = extraEps.tts || (isOR ? 'https://openrouter.ai/api/v1/audio/speech' : '');
    var epStt = extraEps.stt || (isOR ? 'https://openrouter.ai/api/v1/audio/transcriptions' : '');
    var epDecision = extraEps.decision || '';

    return (
      '<div class="magpie-prov-card" style="margin-bottom:0;border:0" data-provider-card="' + esc(p.id) + '">' +
      '<div class="magpie-prov-body" style="padding:2px 2px 6px">' +

      /* Identity rows matching Magpie screenshot */
      '<div class="mq-section-row">' +
      '<div class="mq-section-label">' + esc(t('名称', 'Name')) + '</div>' +
      '<div class="mq-section-content">' +
      '<input class="input mq-identity-input" id="pdmProvName" value="' + esc(p.name) + '" placeholder="OpenRouter" />' +
      '</div></div>' +
      '<div class="mq-section-row">' +
      '<div class="mq-section-label">ID</div>' +
      '<div class="mq-section-content">' +
      '<input class="input mono mq-identity-input" id="pdmProvId" value="' + esc(p.id) + '" readonly style="opacity:0.85" />' +
      '<div class="mq-identity-hint">' + esc(t('Agent 里按 ' + p.id + '/... 选它的模型', 'Select models in Agent as ' + p.id + '/...')) + '</div>' +
      '</div></div>' +

      accountsSectionHtml +

      '<div class="mq-section-row">' +
      '<div class="mq-section-label">' + esc(t('模型', 'Models')) + '</div>' +
      '<div class="mq-section-content">' +
      '<div class="mq-filter-bar">' +
      '<button type="button" class="mq-filter-tab' + (curFilter === 'provider' ? ' active' : '') + '" data-prov-filter="' + esc(p.id) + '" data-filter-val="provider">' + esc(t('供应商列表', 'Provider list')) + '</button>' +
      '<button type="button" class="mq-filter-tab' + (curFilter === 'selected' ? ' active' : '') + '" data-prov-filter="' + esc(p.id) + '" data-filter-val="selected">' + esc(t('仅所选', 'Selected')) + '</button>' +
      '<button type="button" class="mq-filter-tab' + (curFilter === 'latest' ? ' active' : '') + '" data-prov-filter="' + esc(p.id) + '" data-filter-val="latest">' + esc(t('每系最新', 'Latest')) + '</button>' +
      '<button type="button" class="mq-filter-tab' + (curFilter === 'free' ? ' active' : '') + '" data-prov-filter="' + esc(p.id) + '" data-filter-val="free">' + esc(t('仅免费', 'Free') + (totalFreeCount > 0 ? (' (' + totalFreeCount + ')') : '')) + '</button>' +
      '<button type="button" class="mq-filter-tab' + (curFilter === 'all' ? ' active' : '') + '" data-prov-filter="' + esc(p.id) + '" data-filter-val="all">' + esc(t('全部', 'All') + ' (' + totalAllCount + ')') + '</button>' +
      '</div>' +
      '<div class="row" style="gap:6px;flex-wrap:wrap">' +
      '<input class="input" style="flex:1;min-width:160px;height:28px;font-size:12px;border-radius:7px" data-prov-model-search="' + esc(p.id) + '" value="' + esc(searchMap[p.id] || '') + '" placeholder="' + esc(t('筛选 ' + totalAllCount + ' 个模型（对话 / 图像 / 视频 / 语音）...', 'Filter ' + totalAllCount + ' models (chat / image / video / voice)...')) + '" />' +
      '<button type="button" class="btn btn-secondary btn-xs" data-prov-select-all="' + esc(p.id) + '">' + esc(t('全选', 'Select all')) + '</button>' +
      '<button type="button" class="btn btn-secondary btn-xs" data-prov-clear-all="' + esc(p.id) + '">' + esc(t('全不选', 'Clear')) + '</button>' +
      '</div>' +
      '<div id="pdmModelsSlot_' + esc(p.id) + '">' + parts.chatSectionHtml + '</div>' +
      '<div class="mq-add-bar">' +
      '<input class="input mono" id="addModelInput_' + esc(p.id) + '" placeholder="' + esc(t('添加模型 ID...', 'Add model ID...')) + '" />' +
      '<button type="button" class="btn btn-secondary btn-xs" data-prov-add-model="' + esc(p.id) + '">' + esc(t('添加模型', 'Add')) + '</button>' +
      '<button type="button" class="btn btn-secondary btn-xs" data-sync-provider-inline="' + esc(p.id) + '">' + esc(t('重新获取模型', 'Refetch models')) + '</button>' +
      '<button type="button" class="btn btn-secondary btn-xs' + (firstProvProf ? '' : ' hidden') + '" id="pdmInlineTestBtn_' + esc(p.id) + '"' + (firstProvProf ? (' data-test-profile="' + esc(firstProvProf.id) + '"') : '') + '>' + esc(t('测试模型', 'Test')) + '</button>' +
      '<button type="button" class="btn btn-ghost btn-xs" style="gap:4px" id="pdmProfListToggle_' + esc(p.id) + '" data-toggle-prof-list="' + esc(p.id) + '"><span>' + esc(isProfListOpen ? t('收起设置', 'Hide Profiles') : t('模型设置', 'Model Settings')) + '</span>' + (isProfListOpen ? CHEV_UP_SVG : CHEV_DOWN_SVG) + '</button>' +
      '<span class="mq-sync-meta">' + esc(syncedTimeStr) + '</span>' +
      '<button type="button" class="btn btn-ghost btn-xs" data-prov-clear-filter="' + esc(p.id) + '">' + esc(t('清除', 'Reset')) + '</button>' +
      '</div>' +
      '<div style="display:flex;flex-direction:column;gap:5px;margin-top:2px">' +
      '<label class="row" style="gap:7px;font-size:12px;color:var(--text-secondary);cursor:pointer;width:fit-content">' +
      '<input type="checkbox" id="pdmOnlyViaRouting"' + (p.onlyViaRouting ? ' checked' : '') + ' />' +
      '<span>' + esc(t('只通过路由分组使用', 'Only use via routing groups')) + '</span></label>' +
      '<label class="row" style="gap:7px;font-size:12px;color:var(--text-secondary);cursor:pointer;width:fit-content">' +
      '<input type="checkbox" id="pdmFetchModelsList"' + (p.fetchModelsList !== false ? ' checked' : '') + ' />' +
      '<span>' + esc(t('拉取模型列表', 'Fetch model list')) + '</span></label>' +
      '<span style="font-size:11px;color:var(--text-muted)">' + esc(t('Agent 看到的是已勾选的模型。', 'Agents see the checked models.')) + '</span>' +
      '</div>' +
      '<div id="pdmProfilesSlot_' + esc(p.id) + '">' + parts.profilesCollapseHtml + '</div>' +
      '</div>' +
      '</div>' +

      '<div id="pdmExtraModsSlot_' + esc(p.id) + '">' + parts.extraModsHtml + '</div>' +

      '<div class="mq-section-row">' +
      '<div class="mq-section-label">' + esc(t('端点', 'Endpoints')) + '</div>' +
      '<div class="mq-section-content">' +
      '<div class="mq-endpoint-grid">' +
      '<span class="mq-endpoint-label">OpenAI</span><span class="mq-endpoint-url">' + esc(epOpenAi) + '</span>' +
      (epAnthropic ? '<span class="mq-endpoint-label">Anthropic</span><span class="mq-endpoint-url">' + esc(epAnthropic) + '</span>' : '') +
      (epDecision ? '<span class="mq-endpoint-label">Decision</span><span class="mq-endpoint-url">' + esc(epDecision) + '</span>' : '') +
      (epVideo ? '<span class="mq-endpoint-label">Video</span><span class="mq-endpoint-url">' + esc(epVideo) + '</span>' : '') +
      (epTts ? '<span class="mq-endpoint-label">TTS</span><span class="mq-endpoint-url">' + esc(epTts) + '</span>' : '') +
      (epStt ? '<span class="mq-endpoint-label">STT</span><span class="mq-endpoint-url">' + esc(epStt) + '</span>' : '') +
      '</div>' +
      '<div class="row" style="gap:8px;flex-wrap:wrap">' +
      '<button type="button" class="btn btn-secondary btn-xs' + (firstProvProf ? '' : ' hidden') + '" id="pdmEpTestBtn_' + esc(p.id) + '"' + (firstProvProf ? (' data-test-profile="' + esc(firstProvProf.id) + '"') : '') + '>' + esc(t('测试', 'Test')) + '</button>' +
      '<button type="button" class="btn btn-secondary btn-xs" data-edit-provider="' + esc(p.id) + '">' + esc(t('编辑服务商配置', 'Edit Provider')) + '</button>' +
      '<button type="button" class="btn btn-ghost btn-xs" style="gap:4px" data-toggle-prov-adv="' + esc(p.id) + '"><span>' + esc(t('高级', 'Advanced')) + '</span>' + (isAdvOpen ? CHEV_UP_SVG : CHEV_DOWN_SVG) + '</button>' +
      '</div>' +
      (isAdvOpen
        ? '<div class="mq-adv-panel" style="display:flex;flex-direction:column;gap:10px">' +
          '<div class="field-group" style="margin:0"><label class="field-label">' + esc(t('自定义请求头（每行 Key: Value）', 'Custom Headers (one Key: Value per line)')) + '</label>' +
          '<textarea class="textarea mono" id="pdmAdvHeaders" rows="2" style="font-size:11.5px;min-height:54px" placeholder="' + esc(isOR ? 'HTTP-Referer: https://rokbot.dev\\nX-Title: RokBot' : 'X-Custom-Header: value') + '">' + esc(headersTxt) + '</textarea></div>' +
          '<div class="row" style="gap:8px;flex-wrap:wrap">' +
          '<div class="field-group" style="margin:0;width:150px"><label class="field-label">' + esc(t('超时（秒）', 'Timeout (sec)')) + '</label>' +
          '<input class="input mono" id="pdmAdvTimeoutSec" type="number" min="5" max="600" placeholder="120" value="' + esc(p.timeoutMs ? String(Math.round(p.timeoutMs / 1000)) : '') + '" /></div>' +
          '<div class="field-group" style="margin:0;flex:1;min-width:180px"><label class="field-label">' + esc(t('官网 URL', 'Website URL')) + '</label>' +
          '<input class="input mono" id="pdmAdvWebsiteUrl" placeholder="https://..." value="' + esc(p.websiteUrl || '') + '" /></div>' +
          '</div>' +
          '<div style="font-size:11.5px;font-weight:600;color:var(--text-secondary)">' + esc(t('更多端点（可选）', 'More Endpoints (optional)')) + '</div>' +
          '<div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:7px">' +
          '<input class="input mono" id="pdmEpOpenai" style="height:30px;font-size:11.5px" placeholder="OpenAI Chat URL" value="' + esc(extraEps.openai || '') + '" />' +
          '<input class="input mono" id="pdmEpResponses" style="height:30px;font-size:11.5px" placeholder="Responses URL" value="' + esc(extraEps['openai-responses'] || '') + '" />' +
          '<input class="input mono" id="pdmEpAnthropic" style="height:30px;font-size:11.5px" placeholder="Anthropic URL" value="' + esc(extraEps.anthropic || '') + '" />' +
          '<input class="input mono" id="pdmEpDecision" style="height:30px;font-size:11.5px" placeholder="Decision / Rerank URL" value="' + esc(extraEps.decision || '') + '" />' +
          '<input class="input mono" id="pdmEpImage" style="height:30px;font-size:11.5px" placeholder="Image URL" value="' + esc(extraEps.image || '') + '" />' +
          '<input class="input mono" id="pdmEpVideo" style="height:30px;font-size:11.5px" placeholder="Video URL" value="' + esc(extraEps.video || '') + '" />' +
          '<input class="input mono" id="pdmEpStt" style="height:30px;font-size:11.5px" placeholder="STT URL" value="' + esc(extraEps.stt || '') + '" />' +
          '<input class="input mono" id="pdmEpTts" style="height:30px;font-size:11.5px" placeholder="TTS URL" value="' + esc(extraEps.tts || '') + '" />' +
          '</div>' +
          '</div>'
        : '') +
      '</div>' +
      '</div>' +

      '<div class="mq-section-row">' +
      '<div class="mq-section-label">' + esc(t('路由', 'Routing')) + '</div>' +
      '<div class="mq-section-content" style="display:flex;flex-direction:column;gap:8px">' +
      '<div class="row" style="gap:10px;align-items:center;flex-wrap:wrap">' +
      '<span style="font-size:12px;color:var(--text-secondary);min-width:60px">' + esc(t('错误', 'Errors')) + '</span>' +
      '<select class="select" id="pdmErrorHandling" style="width:168px;height:30px;font-size:12px">' +
      '<option value="host"' + ((p.errorHandling || 'host') === 'host' ? ' selected' : '') + '>' + esc(t('由 RokBot 处理', 'Handled by RokBot')) + '</option>' +
      '<option value="passthrough"' + (p.errorHandling === 'passthrough' ? ' selected' : '') + '>' + esc(t('直接透传', 'Pass through')) + '</option>' +
      '</select>' +
      '</div>' +
      '<div class="row" style="gap:10px;align-items:center;flex-wrap:wrap">' +
      '<span style="font-size:12px;color:var(--text-secondary);min-width:60px">' + esc(t('流式输出', 'Streaming')) + '</span>' +
      '<label class="row" style="gap:7px;font-size:12px;color:var(--text-secondary);cursor:pointer">' +
      '<input type="checkbox" id="pdmStreamEnabled"' + (p.streamEnabled !== false ? ' checked' : '') + ' />' +
      '<span>' + esc(t('让服务商流式返回回复', 'Stream replies from provider')) + '</span></label>' +
      '</div>' +
      '<div class="row" style="gap:10px;align-items:center;flex-wrap:wrap">' +
      '<span style="font-size:12px;color:var(--text-secondary);min-width:60px">' + esc(t('备用', 'Fallback')) + '</span>' +
      '<select class="select" id="pdmFallbackProfile" style="flex:1;min-width:200px;height:30px;font-size:12px">' +
      '<option value="">' + esc(t('添加模型或路由组（沿用全局备用链）', 'None (use global fallback chain)')) + '</option>' +
      allProfs.filter(function (pr) { return pr.providerId !== p.id; }).map(function (pr) {
        return '<option value="' + esc(pr.id) + '"' + (p.fallbackProfileId === pr.id ? ' selected' : '') + '>' + esc(pr.name + ' (' + pr.model + ')') + '</option>';
      }).join('') +
      '</select>' +
      '</div>' +
      '</div>' +
      '</div>' +

      '<div class="mq-section-row">' +
      '<div class="mq-section-label">' + esc(t('模型', 'Model')) + '</div>' +
      '<div class="mq-section-content" style="display:flex;flex-direction:column;gap:9px">' +
      '<div style="display:flex;flex-direction:column;gap:5px">' +
      '<div class="row" style="gap:8px;align-items:center"><span style="font-size:12px;color:var(--text-secondary);min-width:96px">' + esc(t('上下文窗口', 'Context Window')) + '</span>' +
      '<input class="input mono" id="pdmCtxInput" style="flex:1;height:30px;font-size:12px" placeholder="' + esc(t('如 128k，或 gpt-6=1m，逗号分隔', 'e.g. 128k, or gpt-6=1m')) + '" value="' + esc(ctxSpec) + '" /></div>' +
      '<div class="mq-ctx-pills mq-ctx-pills-indented" style="margin-left:104px">' +
      [128000, 200000, 256000, 400000, 512000, 1000000].map(function (cVal) {
        return '<button type="button" class="mq-ctx-pill' + (activeCtx === cVal ? ' active' : '') + '" data-apply-ctx="' + esc(p.id) + '" data-ctx-val="' + cVal + '">' + fmtShortCtx(cVal) + '</button>';
      }).join('') +
      '</div>' +
      '</div>' +
      '<div style="display:flex;flex-direction:column;gap:5px">' +
      '<div class="row" style="gap:8px;align-items:center"><span style="font-size:12px;color:var(--text-secondary);min-width:96px">' + esc(t('最大输出', 'Max Output')) + '</span>' +
      '<input class="input mono" id="pdmMaxOutInput" style="flex:1;height:30px;font-size:12px" placeholder="' + esc(t('如 32k，或 gpt-6=128k，逗号分隔', 'e.g. 32k, or gpt-6=128k')) + '" value="' + esc(maxOutSpec) + '" /></div>' +
      '<div class="mq-ctx-pills mq-ctx-pills-indented" style="margin-left:104px">' +
      [8192, 16384, 32768, 65536, 131072].map(function (mVal) {
        var lbl = mVal >= 1024 ? (Math.round(mVal / 1024) + 'K') : String(mVal);
        return '<button type="button" class="mq-ctx-pill' + (p.defaultMaxOutputTokens === mVal ? ' active' : '') + '" data-pdm-maxout-pill="' + mVal + '">' + lbl + '</button>';
      }).join('') +
      '</div>' +
      '</div>' +
      '<div class="row" style="gap:8px;align-items:center"><span style="font-size:12px;color:var(--text-secondary);min-width:96px">' + esc(t('每次请求的图片数', 'Images / Request')) + '</span>' +
      '<input class="input mono" id="pdmMaxImgInput" style="flex:1;height:30px;font-size:12px" placeholder="' + esc(t('例如 8，或 gemini-3-flash=10，逗号分隔', 'e.g. 8, or gemini-3-flash=10')) + '" value="' + esc(maxImgSpec) + '" /></div>' +
      '<div style="display:flex;flex-direction:column;gap:5px">' +
      '<div class="row" style="gap:8px;align-items:center"><span style="font-size:12px;color:var(--text-secondary);min-width:96px">' + esc(t('压缩阈值', 'Compaction')) + '</span>' +
      '<input class="input mono" id="pdmSummaryThreshInput" style="flex:1;height:30px;font-size:12px" placeholder="' + esc(t('如 500k，或 deepseek-v4-flash=272k，逗号分隔', 'e.g. 500k, or model=272k')) + '" value="' + esc(sumThreshSpec) + '" /></div>' +
      '<div class="mq-ctx-pills mq-ctx-pills-indented" style="margin-left:104px">' +
      [128000, 200000, 272000, 500000, 1000000].map(function (sVal) {
        return '<button type="button" class="mq-ctx-pill' + (p.defaultSummaryThresholdTokens === sVal ? ' active' : '') + '" data-pdm-sum-pill="' + sVal + '">' + fmtShortCtx(sVal) + '</button>';
      }).join('') +
      '</div>' +
      '</div>' +
      '<div class="row" style="gap:8px;align-items:center;flex-wrap:wrap">' +
      '<span style="font-size:12px;color:var(--text-secondary);min-width:96px">' + esc(t('快捷添加', 'Quick Add')) + '</span>' +
      '<button type="button" class="btn btn-secondary btn-xs" data-add-custom-modality="' + esc(p.id) + '" data-modality="image">+ Image</button>' +
      '<button type="button" class="btn btn-secondary btn-xs" data-add-custom-modality="' + esc(p.id) + '" data-modality="video">+ Video</button>' +
      '<button type="button" class="btn btn-secondary btn-xs" data-add-custom-modality="' + esc(p.id) + '" data-modality="stt">+ STT</button>' +
      '<button type="button" class="btn btn-secondary btn-xs" data-add-custom-modality="' + esc(p.id) + '" data-modality="tts">+ TTS</button>' +
      '<button type="button" class="btn btn-secondary btn-xs" data-add-custom-modality="' + esc(p.id) + '" data-modality="realtime">+ Realtime</button>' +
      '<button type="button" class="btn btn-secondary btn-xs" data-add-custom-modality="' + esc(p.id) + '" data-modality="decision">+ Decision</button>' +
      '</div>' +
      '</div>' +
      '</div>' +

      '<div class="mq-section-row">' +
      '<div class="mq-section-label">' + esc(t('账单与费用', 'Billing')) + '</div>' +
      '<div class="mq-section-content" style="display:flex;flex-direction:column;gap:8px">' +
      '<div class="row" style="gap:8px;align-items:center;flex-wrap:wrap;justify-content:space-between">' +
      '<div class="row" style="gap:8px;align-items:center">' +
      '<select class="select" id="pdmBillingCurrency" style="width:108px;height:28px;font-size:12px">' +
      '<option value="USD"' + ((p.billingCurrency || 'USD') === 'USD' ? ' selected' : '') + '>USD ($)</option>' +
      '<option value="CNY"' + (p.billingCurrency === 'CNY' ? ' selected' : '') + '>CNY (¥)</option>' +
      '</select>' +
      (function () {
        var meta = (state.modelResp && state.modelResp.pricingCatalogMeta) || {};
        var lbl = meta.cacheReady
          ? ('models.dev · ' + meta.modelCount + t(' 条价格', ' prices'))
          : (t('内置预置 · ', 'Builtin · ') + (meta.builtinCount || 90) + t(' 款', ' models'));
        return '<span class="badge">' + esc(lbl) + '</span>';
      })() +
      '</div>' +
      '<button type="button" class="btn btn-secondary btn-xs" data-sync-pricing-catalog="1">' + esc(t('拉取 models.dev 价格表', 'Sync models.dev Prices')) + '</button>' +
      '</div>' +
      (provProfiles.length > 0
        ? '<div class="table-wrap" style="border:1px solid var(--border-subtle);border-radius:10px;background:var(--bg-card)">' +
          '<table class="mq-billing-table"><thead><tr>' +
          '<th>' + esc(t('模型', 'Model')) + '</th>' +
          '<th>' + esc(t('上下文', 'Ctx')) + '</th>' +
          '<th>' + esc(t('输入 / 输出 ($/1M)', 'In / Out (/1M)')) + '</th>' +
          '<th>' + esc(t('缓存读', 'CacheR')) + '</th>' +
          '<th>' + esc(t('来源', 'Source')) + '</th>' +
          '<th></th>' +
          '</tr></thead><tbody>' +
          provProfiles.slice(0, 16).map(function (pr) {
            var pCtx = fmtShortCtx(pr.contextWindowTokens) || '—';
            var pp = pr.pricing;
            var pSym = (pp && pp.currency === 'CNY') ? '¥' : '$';
            var pInOut = pp ? ((pp.input === 0 && pp.output === 0) ? t('免费', 'Free') : (pSym + fmtPriceNum(pp.input) + ' / ' + pSym + fmtPriceNum(pp.output))) : '—';
            var pCR = (pp && pp.cacheRead != null) ? (pSym + fmtPriceNum(pp.cacheRead)) : '—';
            var pSrc = pp ? priceSourceLabel(pp.source) : '';
            return (
              '<tr>' +
              '<td class="mono" style="max-width:200px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="' + esc(pr.model) + '">' + esc(pr.model) + '</td>' +
              '<td><button type="button" class="route-tune-pill" data-quick-tune-profile="' + esc(pr.id) + '">' + esc(pCtx) + '</button></td>' +
              '<td class="mono">' + esc(pInOut) + '</td>' +
              '<td class="mono" style="color:var(--text-muted)">' + esc(pCR) + '</td>' +
              '<td>' + (pSrc ? '<span class="badge">' + esc(pSrc) + '</span>' : '—') + '</td>' +
              '<td style="text-align:right"><button type="button" class="btn btn-ghost btn-xs" data-quick-tune-profile="' + esc(pr.id) + '">' + esc(t('编辑', 'Edit')) + '</button></td>' +
              '</tr>'
            );
          }).join('') +
          '</tbody></table></div>'
        : '') +
      '</div>' +
      '</div>' +
      '</div>' +
      '</div>'
    );
  }

  function renderModelsProviderListHtml(cfg, defRoute) {
    var providers = (cfg && cfg.providers) || [];
    var profiles = (cfg && cfg.profiles) || [];
    var syncedMap = state.syncedCatalogs || (state.modelResp && state.modelResp.syncedCatalogs) || {};
    var mc = state.mediaConfig || {};
    var mq = (state.modelsSearch || '').trim().toLowerCase();

    var cardsHtml = providers.map(function (p) {
      var provProfiles = profiles.filter(function (pr) { return pr.providerId === p.id; });
      var catEntry = syncedMap[p.id] || { models: [], syncedAtMs: 0, source: 'fallback' };
      var allCatModels = Array.isArray(catEntry.models) ? catEntry.models : [];

      if (mq) {
        var hay = (String(p.name || '') + ' ' + String(p.baseUrl || '')).toLowerCase();
        var matchProf = provProfiles.some(function (pr) {
          return (String(pr.name || '') + ' ' + String(pr.model || '')).toLowerCase().indexOf(mq) !== -1;
        });
        var matchCat = allCatModels.some(function (m) {
          return (String(m.id || '') + ' ' + String(m.displayName || '')).toLowerCase().indexOf(mq) !== -1;
        });
        if (hay.indexOf(mq) === -1 && !matchProf && !matchCat) return '';
      }

      var isDemo = p.baseUrl === 'demo://local';
      var isOAuth = p.authType === 'oauth';
      var isDefProv = Boolean(defRoute && provProfiles.some(function (pr) { return pr.id === defRoute.profileId; }));
      var bKey = resolveModelBrandKey(p.name, p.baseUrl, p.oauthProviderId || '');
      var customSvg = findPluginCustomSvg(p.id, p.oauthProviderId || '');

      var statusDot = isDemo
        ? '<span class="badge badge-info">Demo</span>'
        : isOAuth
          ? ((p.oauthStatus === 'expired' || p.oauthStatus === 'error')
              ? '<span class="badge badge-warning">' + esc(t('需重连', 'Expired')) + '</span>'
              : '<span class="mq-dot-on" title="OAuth connected"></span>')
          : (p.hasApiKey ? '<span class="mq-dot-on" title="Key ready"></span>' : '<span class="badge badge-warning">' + esc(t('未设 Key', 'No Key')) + '</span>');

      var capPills = '';
      if (isDefProv) capPills += '<span class="mq-prov-bound-pill">&#9733; ' + esc(t('默认对话', 'Chat')) + '</span>';
      if (mc.imageGen && mc.imageGen.enabled !== false && mc.imageGen.providerId === p.id) capPills += '<span class="mq-prov-bound-pill">' + esc(t('图像', 'Image')) + '</span>';
      if (mc.videoGen && mc.videoGen.enabled !== false && mc.videoGen.providerId === p.id) capPills += '<span class="mq-prov-bound-pill">' + esc(t('视频', 'Video')) + '</span>';
      if (mc.stt && mc.stt.enabled !== false && mc.stt.providerId === p.id) capPills += '<span class="mq-prov-bound-pill">STT</span>';
      if (mc.tts && mc.tts.enabled !== false && mc.tts.providerId === p.id) capPills += '<span class="mq-prov-bound-pill">TTS</span>';
      if (mc.realtimeVoice && mc.realtimeVoice.enabled !== false && mc.realtimeVoice.providerId === p.id) capPills += '<span class="mq-prov-bound-pill">Realtime</span>';

      return (
        '<div class="mq-connected-card" role="button" tabindex="0" data-open-provider-detail="' + esc(p.id) + '">' +
        '<div class="mq-connected-head">' +
        renderProviderIcon(p.iconKey || bKey, 19, p.iconDataUrl || customSvg) +
        '<span class="mq-connected-name">' + esc(p.name) + '</span>' +
        (p.enabled === false ? '<span class="badge badge-warning">' + esc(t('已停用', 'Off')) + '</span>' : statusDot) +
        '<span class="spacer"></span>' +
        '<button type="button" class="btn btn-secondary btn-xs" style="height:22px;padding:0 8px;font-size:11px" data-sync-provider-card="' + esc(p.id) + '">' + esc(t('同步', 'Sync')) + '</button>' +
        '</div>' +
        '<div class="mq-connected-url">' + esc(p.baseUrl) + '</div>' +
        '<div class="mq-connected-meta">' +
        '<span class="badge">' + esc(p.apiFormat) + '</span>' +
        '<span>' + esc(provProfiles.length + t(' 个已启用', ' active')) + (allCatModels.length ? (' · ' + allCatModels.length + t(' 上游', ' upstream')) : '') + '</span>' +
        capPills +
        '</div>' +
        '</div>'
      );
    }).join('');

    return (
      '<div class="mq-sub-panel">' +
      '<div class="mq-section-header" style="flex-wrap:wrap;gap:8px;margin-bottom:10px">' +
      '<div class="mq-section-title-inline"><strong>' + esc(t('已接入的服务商', 'Connected Providers')) + '</strong><span class="badge badge-info">' + providers.length + '</span><span class="mq-sub-hint">' + esc(t('点击卡片查看详情、模型列表与同步上游', 'Click a card for full config, models & upstream sync')) + '</span></div>' +
      '<div class="row" style="gap:6px">' +
      '<input class="input" id="modelsSearchInput" style="width:205px;height:26px;font-size:11.5px;border-radius:7px;padding:0 9px" value="' + esc(state.modelsSearch || '') + '" placeholder="' + esc(t('搜索已接入服务商或模型 ID...', 'Search providers or models...')) + '" />' +
      '<button type="button" class="btn btn-secondary btn-xs" id="addProviderInlineBtn">+ ' + esc(t('添加服务商', 'Add Provider')) + '</button>' +
      '</div>' +
      '</div>' +
      '<div class="mq-connected-grid">' +
      (cardsHtml || '<div style="grid-column:1/-1;color:var(--text-muted);font-size:12.5px;padding:8px 0">' + esc(t('没有匹配的服务商或模型', 'No matching providers or models')) + '</div>') +
      '</div>' +
      '</div>'
    );
  }

`;
