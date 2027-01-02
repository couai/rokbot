export const ADMIN_UI_CORE_MODEL_PICKER_JS = `
  /* ==================== MAGPIE-STYLE SEARCHABLE MODEL PICKER ==================== */
  var FAV_MODELS_KEY = 'rokbot_fav_models_v1';
  var activeModelPickerCleanup = null;

  function loadFavoriteModels() {
    try {
      var raw = localStorage.getItem(FAV_MODELS_KEY);
      var parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed : [];
    } catch (e) {
      return [];
    }
  }

  function saveFavoriteModels(list) {
    try {
      localStorage.setItem(FAV_MODELS_KEY, JSON.stringify(list || []));
    } catch (e) {}
  }

  function toggleFavoriteModel(favKey) {
    var list = loadFavoriteModels();
    var idx = list.indexOf(favKey);
    if (idx === -1) list.push(favKey);
    else list.splice(idx, 1);
    saveFavoriteModels(list);
    return idx === -1;
  }

  function mpShortCtx(tokens) {
    var n = Number(tokens || 0);
    if (!n) return '';
    if (n >= 1000000) return (n % 1000000 === 0 ? (n / 1000000) : (n / 1000000).toFixed(1)) + 'M';
    return Math.round(n / 1000) + 'K';
  }

  function mpDisplayModelName(prof, prov) {
    if (!prof) return '';
    var nm = String(prof.name || prof.model || '');
    if (prov && prov.name && nm.indexOf(prov.name + ' · ') === 0) {
      return nm.slice((prov.name + ' · ').length);
    }
    return nm || String(prof.model || '');
  }

  function closeModelPickerPopover() {
    if (typeof activeModelPickerCleanup === 'function') {
      var fn = activeModelPickerCleanup;
      activeModelPickerCleanup = null;
      fn();
    }
  }

  function renderModelPickerTriggerHtml(opts) {
    var cfg = (state.modelResp && state.modelResp.config) || {};
    var providers = cfg.providers || [];
    var profiles = cfg.profiles || [];
    var selId = opts.selectedProfileId || '';
    var selProf = selId ? profiles.find(function (pr) { return pr.id === selId; }) : null;
    var selProv = selProf ? providers.find(function (p) { return p.id === selProf.providerId; }) : null;

    var hiddenAttrs = '';
    if (opts.inputId) hiddenAttrs += ' id="' + esc(opts.inputId) + '"';
    if (opts.dataAttr) hiddenAttrs += ' ' + opts.dataAttr + '="' + esc(opts.dataVal || '') + '"';

    var innerHtml = '';
    if (selProf) {
      var bKey = resolveProfileBrandKey(selProf, selProv);
      var disp = mpDisplayModelName(selProf, selProv);
      innerHtml =
        renderProviderIcon(bKey, 16) +
        '<span class="mp-trigger-name">' + esc(disp) + '</span>' +
        (selProf.model && selProf.model !== disp ? '<span class="mp-trigger-id">' + esc(selProf.model) + '</span>' : '') +
        MP_CHEV_SVG;
    } else {
      var emptyLabel = opts.emptyLabel || (opts.allowInherit ? t('沿用默认路由', 'Follow Default Route') : t('选择模型...', 'Select model...'));
      innerHtml =
        '<span class="mp-trigger-name" style="color:var(--text-muted);font-weight:400">' + esc(emptyLabel) + '</span>' +
        MP_CHEV_SVG;
    }

    var trigAttrs = ' data-mp-trigger="1"';
    if (opts.triggerId) trigAttrs += ' id="' + esc(opts.triggerId) + '"';
    if (opts.triggerDataAttr) trigAttrs += ' ' + opts.triggerDataAttr + '="' + esc(opts.triggerDataVal || '') + '"';
    if (opts.allowInherit) trigAttrs += ' data-mp-inherit="1"';
    if (opts.emptyLabel) trigAttrs += ' data-mp-empty="' + esc(opts.emptyLabel) + '"';
    if (selId) trigAttrs += ' data-mp-selected="' + esc(selId) + '"';

    return (
      '<div class="mp-trigger-wrap"' + (opts.wrapStyle ? (' style="' + esc(opts.wrapStyle) + '"') : '') + '>' +
      '<input type="hidden" value="' + esc(selId) + '"' + hiddenAttrs + ' />' +
      '<button type="button" class="mp-trigger"' + trigAttrs + '>' + innerHtml + '</button>' +
      '</div>'
    );
  }

  function updateModelPickerTriggerVisual(triggerEl, prof, opts) {
    if (!triggerEl) return;
    var wrap = triggerEl.closest ? triggerEl.closest('.mp-trigger-wrap') : triggerEl.parentElement;
    var hidden = wrap ? wrap.querySelector('input[type="hidden"]') : null;
    var cfg = (state.modelResp && state.modelResp.config) || {};
    var providers = cfg.providers || [];
    if (hidden) hidden.value = prof ? prof.id : '';
    triggerEl.setAttribute('data-mp-selected', prof ? prof.id : '');
    if (prof) {
      var prov = providers.find(function (p) { return p.id === prof.providerId; });
      var bKey = resolveProfileBrandKey(prof, prov);
      var disp = mpDisplayModelName(prof, prov);
      triggerEl.innerHTML =
        renderProviderIcon(bKey, 16) +
        '<span class="mp-trigger-name">' + esc(disp) + '</span>' +
        (prof.model && prof.model !== disp ? '<span class="mp-trigger-id">' + esc(prof.model) + '</span>' : '') +
        MP_CHEV_SVG;
    } else {
      var emptyLabel = (opts && opts.emptyLabel) || triggerEl.getAttribute('data-mp-empty') || ((opts && opts.allowInherit) || triggerEl.getAttribute('data-mp-inherit') === '1' ? t('沿用默认路由', 'Follow Default Route') : t('选择模型...', 'Select model...'));
      triggerEl.innerHTML =
        '<span class="mp-trigger-name" style="color:var(--text-muted);font-weight:400">' + esc(emptyLabel) + '</span>' +
        MP_CHEV_SVG;
    }
  }

  function mountModelPickerOverlay(triggerEl, providers, opts) {
    closeAllCustomSelects();
    closeModelPickerPopover();

    var isMobile = (typeof window !== 'undefined' ? (window.innerWidth || 1024) : 1024) <= 640;
    var activeScope = 'all';
    var searchVal = '';
    var onUpdate = (opts && opts.onUpdate) || function () {};
    var sheetTitle = (opts && opts.title) || t('选择模型', 'Select model');

    var pop = document.createElement('div');
    pop.className = 'mp-popover' + (isMobile ? ' is-mobile-sheet' : '');
    if (isMobile) {
      pop.setAttribute('role', 'dialog');
      pop.setAttribute('aria-modal', 'true');
      pop.setAttribute('aria-label', sheetTitle);
    }
    pop.innerHTML =
      (isMobile
        ? '<div class="mp-sheet-handle"></div>' +
          '<div class="mp-sheet-header">' +
          '<strong class="mp-sheet-title">' + esc(sheetTitle) + '</strong>' +
          '<button type="button" class="mp-sheet-close" id="mpSheetCloseBtn" aria-label="' + esc(t('关闭', 'Close')) + '">&times;</button>' +
          '</div>'
        : '') +
      '<div class="mp-search-wrap">' +
      '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="var(--text-muted)" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>' +
      '<input type="text" id="mpSearchInput" placeholder="' + esc(t('筛选，或输入任意模型 ID...', 'Filter, or enter any model ID...')) + '" autocomplete="off" />' +
      '</div>' +
      '<div class="mp-body">' +
      '<div class="mp-rail" id="mpRail"></div>' +
      '<div class="mp-list" id="mpList"></div>' +
      '</div>';

    var backdrop = null;
    if (isMobile) {
      backdrop = document.createElement('div');
      backdrop.className = 'mp-sheet-backdrop';
      backdrop.appendChild(pop);
      document.body.appendChild(backdrop);
      acquireBodyScrollLock();
      var downOnBackdrop = false;
      backdrop.onmousedown = function (ev) {
        downOnBackdrop = Boolean(ev && ev.target === backdrop);
      };
      backdrop.ontouchstart = function (ev) {
        downOnBackdrop = Boolean(ev && ev.target === backdrop);
      };
      backdrop.onclick = function (ev) {
        if (ev && ev.target === backdrop && (downOnBackdrop || ev.detail === 0)) {
          closeModelPickerPopover();
        }
        downOnBackdrop = false;
      };
      var closeBtn = pop.querySelector('#mpSheetCloseBtn');
      if (closeBtn) closeBtn.onclick = function () { closeModelPickerPopover(); };
    } else {
      document.body.appendChild(pop);
    }

    var positionPop = function () {
      if (isMobile) return;
      var rect = triggerEl.getBoundingClientRect();
      var vw = window.innerWidth;
      var vh = window.innerHeight;
      var popW = Math.min(510, vw - 16);
      var popH = Math.min(430, vh - 24);
      var left = Math.max(8, Math.min(rect.left, vw - popW - 8));
      var top = rect.bottom + 6;
      if (top + popH > vh - 8 && rect.top - popH - 6 >= 8) {
        top = rect.top - popH - 6;
      } else if (top + popH > vh - 8) {
        top = Math.max(8, vh - popH - 8);
      }
      pop.style.left = Math.round(left) + 'px';
      pop.style.top = Math.round(top) + 'px';
      pop.style.width = Math.round(popW) + 'px';
      pop.style.maxHeight = Math.round(popH) + 'px';
    };
    positionPop();

    var onDocDown = function (ev) {
      if (isMobile) return;
      if (pop.contains(ev.target) || triggerEl.contains(ev.target)) return;
      closeModelPickerPopover();
    };
    var onKeyDown = function (ev) {
      if (ev.key === 'Escape') {
        ev.stopPropagation();
        closeModelPickerPopover();
      }
    };
    var onScroll = function (ev) {
      if (isMobile) return;
      if (ev && pop.contains(ev.target)) return;
      positionPop();
    };
    var cleanup = function () {
      document.removeEventListener('mousedown', onDocDown, true);
      document.removeEventListener('touchstart', onDocDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('resize', positionPop);
      window.removeEventListener('scroll', onScroll, true);
      if (backdrop) {
        releaseBodyScrollLock();
        if (backdrop.parentNode) backdrop.parentNode.removeChild(backdrop);
      } else if (pop.parentNode) {
        pop.parentNode.removeChild(pop);
      }
    };
    if (!isMobile) {
      document.addEventListener('mousedown', onDocDown, true);
      document.addEventListener('touchstart', onDocDown, true);
      window.addEventListener('resize', positionPop);
      window.addEventListener('scroll', onScroll, true);
    }
    document.addEventListener('keydown', onKeyDown, true);
    activeModelPickerCleanup = cleanup;

    var gridSvg = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="4" y="4" width="6.5" height="6.5" rx="1.5"/><rect x="13.5" y="4" width="6.5" height="6.5" rx="1.5"/><rect x="4" y="13.5" width="6.5" height="6.5" rx="1.5"/><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.5"/></svg>';
    var starSvg = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="m12 3.5 2.6 5.3 5.9.8-4.2 4.1 1 5.8-5.3-2.8-5.3 2.8 1-5.8-4.2-4.1 5.9-.8z"/></svg>';

    var renderRail = function () {
      var railEl = pop.querySelector('#mpRail');
      if (!railEl) return;
      var html =
        '<button type="button" class="mp-rail-btn' + (activeScope === 'all' ? ' active' : '') + '" data-mp-scope="all" title="' + esc(t('全部服务商', 'All providers')) + '">' + gridSvg + '</button>' +
        '<button type="button" class="mp-rail-btn' + (activeScope === 'fav' ? ' active' : '') + '" data-mp-scope="fav" title="' + esc(t('收藏', 'Favorites')) + '">' + starSvg + '</button>' +
        (providers.length > 0 ? '<div class="mp-rail-sep"></div>' : '');
      html += providers.map(function (p) {
        var bKey = resolveModelBrandKey(p.name, p.baseUrl, p.oauthProviderId || '');
        return '<button type="button" class="mp-rail-btn' + (activeScope === p.id ? ' active' : '') + '" data-mp-scope="' + esc(p.id) + '" title="' + esc(p.name) + '">' + renderProviderIcon(bKey, 17) + '</button>';
      }).join('');
      railEl.innerHTML = html;
      var rBtns = railEl.querySelectorAll('[data-mp-scope]');
      for (var i = 0; i < rBtns.length; i++) {
        rBtns[i].onclick = function () {
          activeScope = this.getAttribute('data-mp-scope') || 'all';
          renderRail();
          onUpdate(activeScope, searchVal);
        };
      }
    };

    var sInput = pop.querySelector('#mpSearchInput');
    if (sInput) {
      var composing = false;
      sInput.addEventListener('compositionstart', function () { composing = true; });
      sInput.addEventListener('compositionend', function () {
        composing = false;
        searchVal = sInput.value;
        onUpdate(activeScope, searchVal);
      });
      sInput.oninput = function () {
        if (composing) return;
        searchVal = sInput.value;
        onUpdate(activeScope, searchVal);
      };
      if (!isMobile) {
        setTimeout(function () { sInput.focus(); }, 10);
      }
    }

    return {
      pop: pop,
      renderRail: renderRail,
      getState: function () { return { activeScope: activeScope, searchVal: searchVal }; }
    };
  }

  function openModelPickerPopover(triggerEl, opts) {
    if (!triggerEl) return;
    opts = opts || {};

    var cfg = (state.modelResp && state.modelResp.config) || {};
    var providers = cfg.providers || [];
    var profiles = cfg.profiles || [];
    var syncedMap = state.syncedCatalogs || (state.modelResp && state.modelResp.syncedCatalogs) || {};
    var defProfId = (cfg.defaultRoute && cfg.defaultRoute.profileId) || '';
    var allowInherit = Boolean(opts.allowInherit || triggerEl.getAttribute('data-mp-inherit') === '1');
    var selectedId = opts.selectedProfileId != null ? opts.selectedProfileId : (triggerEl.getAttribute('data-mp-selected') || '');

    var shell = mountModelPickerOverlay(triggerEl, providers, {
      title: opts.title || t('选择模型', 'Select model'),
      onUpdate: function (nextScope, nextSearch) { renderList(nextScope, nextSearch); }
    });
    var pop = shell.pop;

    var enableAndSelect = async function (providerId, modelId, displayName, ctxTokens) {
      try {
        var payload = {
          model: modelId,
          modality: 'chat',
          displayName: displayName || modelId,
          enableProfile: true
        };
        if (Number(ctxTokens) >= 1024) {
          payload.contextWindowTokens = Number(ctxTokens);
        }
        var res = await api('/model/providers/' + encodeURIComponent(providerId) + '/custom-model', {
          method: 'POST',
          body: JSON.stringify(payload)
        });
        if (res.config) {
          state.modelResp = state.modelResp || { ok: true };
          state.modelResp.config = res.config;
        }
        if (res.syncedCatalog) {
          state.syncedCatalogs = state.syncedCatalogs || {};
          state.syncedCatalogs[providerId] = res.syncedCatalog;
        }
        var latestProfiles = (state.modelResp && state.modelResp.config && state.modelResp.config.profiles) || [];
        var createdProf = res.profileCreated || latestProfiles.find(function (pr) { return pr.providerId === providerId && pr.model === modelId; });
        if (createdProf) {
          updateModelPickerTriggerVisual(triggerEl, createdProf, opts);
          closeModelPickerPopover();
          if (typeof opts.onSelect === 'function') opts.onSelect(createdProf.id, createdProf);
        }
      } catch (err) {
        toast((err && err.message) || t('启用模型失败', 'Failed to enable model'), 'danger');
      }
    };

    var renderList = function (activeScope, searchVal) {
      if (activeScope == null) {
        var st = shell.getState();
        activeScope = st.activeScope;
        searchVal = st.searchVal;
      }
      var listEl = pop.querySelector('#mpList');
      if (!listEl) return;
      var favs = loadFavoriteModels();
      var q = String(searchVal || '').trim().toLowerCase();
      var html = '';

      if (allowInherit && !q && activeScope === 'all') {
        html +=
          '<div class="mp-item' + (!selectedId ? ' selected' : '') + '" data-mp-pick-id="">' +
          '<span class="mp-item-name" style="color:var(--text-secondary)">' + esc(t('沿用默认路由', 'Follow Default Route')) + '</span>' +
          '<span class="mp-item-id">' + esc(t('自动继承当前主模型', 'Inherit primary model')) + '</span>' +
          '</div>';
      }

      var matchCount = 0;
      var exactMatch = false;
      var visibleProviders = providers.filter(function (p) {
        return activeScope === 'all' || activeScope === 'fav' || activeScope === p.id;
      });

      visibleProviders.forEach(function (p) {
        var bKey = resolveModelBrandKey(p.name, p.baseUrl, p.oauthProviderId || '');
        var provProfiles = profiles.filter(function (pr) { return pr.providerId === p.id; });
        var profByModel = {};
        provProfiles.forEach(function (pr) { profByModel[pr.model] = pr; });

        var catEntry = syncedMap[p.id];
        var syncedChat = (catEntry && Array.isArray(catEntry.models))
          ? catEntry.models.filter(function (m) { return (!m.modality || m.modality === 'chat') && !m.hidden; })
          : [];

        var groupItems = '';
        provProfiles.forEach(function (pr) {
          var favKey = p.id + '::' + pr.model;
          var isFav = favs.indexOf(favKey) !== -1;
          if (activeScope === 'fav' && !isFav) return;
          var disp = mpDisplayModelName(pr, p);
          if (q) {
            var hay = (disp + ' ' + pr.model + ' ' + p.name).toLowerCase();
            if (hay.indexOf(q) === -1) return;
          }
          if (q && pr.model.toLowerCase() === q) exactMatch = true;
          matchCount += 1;
          var isSel = selectedId === pr.id;
          var badgeTxt = pr.id === defProfId ? t('默认', 'Default') : (p.authType === 'oauth' ? 'OAuth' : mpShortCtx(pr.contextWindowTokens));
          var itemBrandKey = resolveProfileBrandKey(pr, p);
          groupItems +=
            '<div class="mp-item' + (isSel ? ' selected' : '') + '" data-mp-pick-id="' + esc(pr.id) + '">' +
            renderProviderIcon(itemBrandKey, 16) +
            '<span class="mp-item-name">' + esc(disp) + '</span>' +
            (badgeTxt ? '<span class="mp-item-badge">' + esc(badgeTxt) + '</span>' : '') +
            '<span class="mp-item-id">' + esc(pr.model) + '</span>' +
            '<button type="button" class="mp-star-btn' + (isFav ? ' starred' : '') + '" data-mp-fav="' + esc(favKey) + '" title="' + esc(t('收藏', 'Favorite')) + '">' + (isFav ? '&#9733;' : '&#9734;') + '</button>' +
            '</div>';
        });

        // Also offer synced upstream chat models not yet enabled as profiles
        var extraShown = 0;
        syncedChat.forEach(function (m) {
          if (profByModel[m.id]) return;
          if (extraShown >= 24 && !q) return;
          var favKey = p.id + '::' + m.id;
          var isFav = favs.indexOf(favKey) !== -1;
          if (activeScope === 'fav' && !isFav) return;
          var disp = m.displayName || m.id;
          if (q) {
            var hay = (disp + ' ' + m.id + ' ' + p.name).toLowerCase();
            if (hay.indexOf(q) === -1) return;
          }
          if (q && m.id.toLowerCase() === q) exactMatch = true;
          matchCount += 1;
          extraShown += 1;
          var syncBrandKey = resolveProfileBrandKey({ model: m.id, name: disp }, p);
          groupItems +=
            '<div class="mp-item" data-mp-enable-prov="' + esc(p.id) + '" data-mp-enable-model="' + esc(m.id) + '" data-mp-enable-name="' + esc(disp) + '" data-mp-enable-ctx="' + esc(String(m.contextWindowTokens || 128000)) + '">' +
            renderProviderIcon(syncBrandKey, 16) +
            '<span class="mp-item-name">' + esc(disp) + '</span>' +
            '<span class="mp-item-badge">+ ' + esc(t('启用', 'Add')) + '</span>' +
            '<span class="mp-item-id">' + esc(m.id) + '</span>' +
            '<button type="button" class="mp-star-btn' + (isFav ? ' starred' : '') + '" data-mp-fav="' + esc(favKey) + '" title="' + esc(t('收藏', 'Favorite')) + '">' + (isFav ? '&#9733;' : '&#9734;') + '</button>' +
            '</div>';
        });

        if (groupItems) {
          html += '<div class="mp-group-title">' + renderProviderIcon(bKey, 13) + '<span>' + esc(p.name) + '</span></div>' + groupItems;
        }
      });

      if (q && !exactMatch && providers.length > 0) {
        var targetProv = (activeScope !== 'all' && activeScope !== 'fav')
          ? providers.find(function (p) { return p.id === activeScope; })
          : (providers.find(function (p) { return p.baseUrl !== 'demo://local'; }) || providers[0]);
        if (targetProv) {
          html +=
            '<div class="mp-group-title">' + esc(t('自定义模型 ID', 'Custom model ID')) + '</div>' +
            '<div class="mp-item" data-mp-enable-prov="' + esc(targetProv.id) + '" data-mp-enable-model="' + esc(String(searchVal || '').trim()) + '" data-mp-enable-name="' + esc(String(searchVal || '').trim()) + '" data-mp-enable-ctx="">' +
            '<span class="mp-item-badge">+ ' + esc(t('添加', 'Use')) + '</span>' +
            '<span class="mp-item-name">' + esc(t('使用自定义模型 ID: ', 'Use custom model ID: ') + '"' + String(searchVal || '').trim() + '"') + '</span>' +
            '<span class="mp-item-id">' + esc(targetProv.name) + '</span>' +
            '</div>';
        }
      }

      if (!html && matchCount === 0) {
        html = '<div style="padding:20px;text-align:center;font-size:12.5px;color:var(--text-muted)">' + esc(activeScope === 'fav' ? t('暂无收藏模型，点击右侧星标收藏', 'No favorite models yet') : t('无匹配模型', 'No matching models')) + '</div>';
      }

      listEl.innerHTML = html;

      var favBtns = listEl.querySelectorAll('[data-mp-fav]');
      for (var fb = 0; fb < favBtns.length; fb++) {
        favBtns[fb].onclick = function (ev) {
          ev.stopPropagation();
          var fk = this.getAttribute('data-mp-fav');
          toggleFavoriteModel(fk);
          renderList(activeScope, searchVal);
        };
      }

      var pickRows = listEl.querySelectorAll('[data-mp-pick-id]');
      for (var pr = 0; pr < pickRows.length; pr++) {
        pickRows[pr].onclick = function () {
          var pid = this.getAttribute('data-mp-pick-id') || '';
          var prof = pid ? profiles.find(function (x) { return x.id === pid; }) : null;
          updateModelPickerTriggerVisual(triggerEl, prof, opts);
          closeModelPickerPopover();
          if (typeof opts.onSelect === 'function') opts.onSelect(pid, prof);
        };
      }

      var enRows = listEl.querySelectorAll('[data-mp-enable-prov]');
      for (var er = 0; er < enRows.length; er++) {
        enRows[er].onclick = function () {
          var pvId = this.getAttribute('data-mp-enable-prov');
          var mdId = this.getAttribute('data-mp-enable-model');
          var mdNm = this.getAttribute('data-mp-enable-name');
          var mdCtx = this.getAttribute('data-mp-enable-ctx');
          enableAndSelect(pvId, mdId, mdNm, mdCtx);
        };
      }
    };

    shell.renderRail();
    renderList('all', '');
  }
`;
