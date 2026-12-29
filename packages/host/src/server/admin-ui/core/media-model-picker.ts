export const ADMIN_UI_CORE_MEDIA_MODEL_PICKER_JS = `
  /* ==================== MAGPIE-STYLE SEARCHABLE MEDIA MODEL PICKER ==================== */
  function matchProviderPreset(prov, catalog) {
    var base = String(prov.baseUrl || '').replace(/\\/+$/, '').toLowerCase();
    var exact = catalog.find(function (item) {
      if (!item || !item.baseUrl) return false;
      var root = item.baseUrl.replace(/\\/+$/, '').toLowerCase();
      return base === root || base.indexOf(root + '/') === 0;
    });
    if (exact) return exact;
    var byId = catalog.find(function (item) { return item && (prov.id === ('prov-' + item.id) || prov.id === item.id); });
    if (byId) return byId;
    var host = '';
    try { host = new URL(base).hostname; } catch (e) {}
    if (!host || host === 'your-relay.example.com' || host === 'your_resource.openai.azure.com') return;
    return catalog.find(function (item) {
      try { return item && item.baseUrl && new URL(item.baseUrl).hostname === host; } catch (e) { return false; }
    });
  }

  function collectMediaModelsForProvider(prov, modality) {
    if (!prov) return [];
    var syncedMap = state.syncedCatalogs || (state.modelResp && state.modelResp.syncedCatalogs) || {};
    var catalogList = state.providerCatalog || [];
    var out = [];
    var seen = {};
    var pushUnique = function (m) {
      if (!m || !m.id) return;
      var k = String(m.id).toLowerCase();
      if (seen[k]) return;
      seen[k] = true;
      out.push({
        id: String(m.id),
        displayName: String(m.displayName || m.id),
        modality: m.modality || modality,
        isFree: Boolean(m.isFree || String(m.id).toLowerCase().indexOf('-free') !== -1 || String(m.id).toLowerCase().indexOf(':free') !== -1),
        source: m.source || 'builtin'
      });
    };

    var matchedPreset = matchProviderPreset(prov, catalogList);
    if (matchedPreset && Array.isArray(matchedPreset.mediaModels)) {
      matchedPreset.mediaModels.forEach(function (mm) {
        if (mm && mm.modality === modality) pushUnique(mm);
      });
    }

    var syncedEntry = syncedMap[prov.id];
    if (syncedEntry && Array.isArray(syncedEntry.models)) {
      syncedEntry.models.forEach(function (sm) {
        if (sm && sm.modality === modality && !sm.hidden) pushUnique(sm);
      });
    }
    if (prov.enabledMediaModels && Array.isArray(prov.enabledMediaModels[modality])) {
      var allowedSet = {};
      prov.enabledMediaModels[modality].forEach(function (aid) { allowedSet[String(aid)] = true; });
      out = out.filter(function (item) { return Boolean(allowedSet[item.id]); });
    }
    return out;
  }

  function renderMediaModelPickerInnerHtml(opts) {
    var cfg = (state.modelResp && state.modelResp.config) || {};
    var providers = cfg.providers || [];
    var provId = opts.providerId || '';
    var modelId = opts.model || '';
    var prov = provId ? providers.find(function (p) { return p.id === provId; }) : null;
    if (prov) {
      var list = collectMediaModelsForProvider(prov, opts.modality);
      var hit = modelId ? list.find(function (m) { return m.id === modelId; }) : null;
      var disp = hit ? hit.displayName : (modelId || prov.name);
      var bKey = resolveModelBrandKey(prov.name, prov.baseUrl, prov.oauthProviderId || '');
      var isFree = Boolean((hit && hit.isFree) || String(modelId || '').toLowerCase().indexOf('-free') !== -1 || String(modelId || '').toLowerCase().indexOf(':free') !== -1);
      return (
        renderProviderIcon(bKey, 16) +
        '<span class="mp-trigger-name">' + esc(disp) + '</span>' +
        (isFree ? '<span class="mq-free-tag">' + esc(t('免费', 'Free')) + '</span>' : '') +
        (modelId && modelId !== disp ? '<span class="mp-trigger-id">' + esc(modelId) + '</span>' : '') +
        MP_CHEV_SVG
      );
    }
    var emptyLabel = opts.builtinLabel || t('内置默认', 'Built-in Default');
    return (
      '<span class="mp-trigger-name" style="color:var(--text-muted);font-weight:500">' + esc(emptyLabel) + '</span>' +
      (modelId ? '<span class="mp-trigger-id">' + esc(modelId) + '</span>' : '') +
      MP_CHEV_SVG
    );
  }

  function renderMediaModelPickerTriggerHtml(opts) {
    var provId = opts.providerId || '';
    var modelId = opts.model || '';
    var trigAttrs = ' data-media-model-picker="' + esc(opts.modality || 'tts') + '"';
    if (opts.triggerId) trigAttrs += ' id="' + esc(opts.triggerId) + '"';
    if (opts.triggerDataAttr) trigAttrs += ' ' + opts.triggerDataAttr + '="' + esc(opts.triggerDataVal || '') + '"';
    if (provId) trigAttrs += ' data-mmp-prov="' + esc(provId) + '"';
    if (modelId) trigAttrs += ' data-mmp-model="' + esc(modelId) + '"';
    if (opts.builtinLabel) trigAttrs += ' data-mmp-builtin="' + esc(opts.builtinLabel) + '"';
    return (
      '<div class="mp-trigger-wrap"' + (opts.wrapStyle ? (' style="' + esc(opts.wrapStyle) + '"') : '') + '>' +
      '<input type="hidden" id="' + esc(opts.providerInputId) + '" value="' + esc(provId) + '" />' +
      '<input type="hidden" id="' + esc(opts.modelInputId) + '" value="' + esc(modelId) + '" />' +
      '<button type="button" class="mp-trigger"' + trigAttrs + '>' +
      renderMediaModelPickerInnerHtml(opts) +
      '</button>' +
      '</div>'
    );
  }

  function openMediaModelPickerPopover(triggerEl, opts) {
    if (!triggerEl) return;
    opts = opts || {};

    var modality = opts.modality || triggerEl.getAttribute('data-media-model-picker') || 'tts';
    var cfg = (state.modelResp && state.modelResp.config) || {};
    var providers = (cfg.providers || []).filter(function (p) { return p && p.baseUrl !== 'demo://local'; });
    var selectedProvId = opts.providerId != null ? opts.providerId : (triggerEl.getAttribute('data-mmp-prov') || '');
    var selectedModelId = opts.model != null ? opts.model : (triggerEl.getAttribute('data-mmp-model') || '');
    var builtinLabel = opts.builtinLabel || triggerEl.getAttribute('data-mmp-builtin') || t('内置默认', 'Built-in Default');

    // Sort providers: matching modality first, active provider first, dedicated media providers before aggregators
    var isAggregatorProv = function (p) {
      var hay = ((p.id || '') + ' ' + (p.baseUrl || '') + ' ' + (p.name || '')).toLowerCase();
      return hay.indexOf('openrouter') !== -1 || hay.indexOf('ai302') !== -1 || hay.indexOf('aihubmix') !== -1;
    };
    providers.sort(function (a, b) {
      var ca = collectMediaModelsForProvider(a, modality).length;
      var cb = collectMediaModelsForProvider(b, modality).length;
      var aHas = ca > 0 ? 1 : 0;
      var bHas = cb > 0 ? 1 : 0;
      if (bHas !== aHas) return bHas - aHas;
      var aSel = selectedProvId && a.id === selectedProvId ? 1 : 0;
      var bSel = selectedProvId && b.id === selectedProvId ? 1 : 0;
      if (bSel !== aSel) return bSel - aSel;
      if (aHas && bHas) {
        var aAgg = isAggregatorProv(a) ? 1 : 0;
        var bAgg = isAggregatorProv(b) ? 1 : 0;
        if (aAgg !== bAgg) return aAgg - bAgg;
      }
      if (cb !== ca) return cb - ca;
      return String(a.name || a.id).localeCompare(String(b.name || b.id));
    });

    var shell = mountModelPickerOverlay(triggerEl, providers, {
      title: opts.title || t('选择媒体模型', 'Select media model'),
      onUpdate: function (nextScope, nextSearch) { renderList(nextScope, nextSearch); }
    });
    var pop = shell.pop;

    var commitPick = function (nextProvId, nextModelId, isCustom) {
      closeModelPickerPopover();
      if (typeof opts.onSelect === 'function') {
        opts.onSelect(nextProvId, nextModelId, Boolean(isCustom));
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

      if (activeScope === 'all' && !q) {
        html +=
          '<div class="mp-item' + (!selectedProvId ? ' selected' : '') + '" data-mmp-pick-prov="" data-mmp-pick-model="">' +
          '<span class="mp-item-name" style="color:var(--text-secondary)">' + esc(builtinLabel) + '</span>' +
          '<span class="mp-item-id">' + esc(t('使用内置默认通道', 'Use built-in default')) + '</span>' +
          '</div>' +
          '<div class="mp-item" data-mmp-pick-prov="__custom__" data-mmp-pick-model="' + esc(selectedModelId) + '">' +
          '<span class="mp-item-badge">' + esc(t('高级', 'Adv')) + '</span>' +
          '<span class="mp-item-name" style="color:var(--text-secondary)">' + esc(t('自定义独立接口...', 'Custom standalone endpoint...')) + '</span>' +
          '</div>';
      }

      var matchCount = 0;
      var exactMatch = false;
      var visibleProviders = providers.filter(function (p) {
        return activeScope === 'all' || activeScope === 'fav' || activeScope === p.id;
      });

      visibleProviders.forEach(function (p) {
        var bKey = resolveModelBrandKey(p.name, p.baseUrl, p.oauthProviderId || '');
        var items = collectMediaModelsForProvider(p, modality);
        var groupItems = '';

        items.forEach(function (m) {
          var favKey = 'media:' + modality + '::' + p.id + '::' + m.id;
          var isFav = favs.indexOf(favKey) !== -1;
          if (activeScope === 'fav' && !isFav) return;
          if (q) {
            var hay = (m.displayName + ' ' + m.id + ' ' + p.name).toLowerCase();
            if (hay.indexOf(q) === -1) return;
          }
          if (q && m.id.toLowerCase() === q) exactMatch = true;
          matchCount += 1;
          var isSel = selectedProvId === p.id && selectedModelId === m.id;
          var isFree = Boolean(m.isFree || m.id.toLowerCase().indexOf('-free') !== -1 || m.id.toLowerCase().indexOf(':free') !== -1);
          var badgeHtml = isFree
            ? '<span class="mq-free-tag">' + esc(t('免费', 'Free')) + '</span>'
            : (p.authType === 'oauth' ? '<span class="mp-item-badge">OAuth</span>' : '');
          groupItems +=
            '<div class="mp-item' + (isSel ? ' selected' : '') + '" data-mmp-pick-prov="' + esc(p.id) + '" data-mmp-pick-model="' + esc(m.id) + '">' +
            renderProviderIcon(bKey, 16) +
            '<span class="mp-item-name">' + esc(m.displayName) + '</span>' +
            badgeHtml +
            '<span class="mp-item-id">' + esc(m.id) + '</span>' +
            '<button type="button" class="mp-star-btn' + (isFav ? ' starred' : '') + '" data-mp-fav="' + esc(favKey) + '" title="' + esc(t('收藏', 'Favorite')) + '">' + (isFav ? '&#9733;' : '&#9734;') + '</button>' +
            '</div>';
        });

        if (groupItems) {
          html += '<div class="mp-group-title">' + renderProviderIcon(bKey, 13) + '<span>' + esc(p.name) + '</span></div>' + groupItems;
        } else if (activeScope === p.id && !q) {
          html += '<div style="padding:14px;font-size:12px;color:var(--text-muted)">' + esc(t('该服务商暂无预置 ' + modality.toUpperCase() + ' 模型，可在顶部搜索框输入自定义模型 ID 使用。', 'No preset ' + modality.toUpperCase() + ' models for this provider. Type a custom model ID above.')) + '</div>';
        }
      });

      if (q && !exactMatch && providers.length > 0) {
        var targetProv = (activeScope !== 'all' && activeScope !== 'fav')
          ? providers.find(function (p) { return p.id === activeScope; })
          : (selectedProvId ? providers.find(function (p) { return p.id === selectedProvId; }) : providers[0]);
        if (targetProv) {
          html +=
            '<div class="mp-group-title">' + esc(t('自定义模型 ID', 'Custom model ID')) + '</div>' +
            '<div class="mp-item" data-mmp-pick-prov="' + esc(targetProv.id) + '" data-mmp-pick-model="' + esc(String(searchVal || '').trim()) + '">' +
            '<span class="mp-item-badge">+ ' + esc(t('使用', 'Use')) + '</span>' +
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

      var pickRows = listEl.querySelectorAll('[data-mmp-pick-prov]');
      for (var pr = 0; pr < pickRows.length; pr++) {
        pickRows[pr].onclick = function () {
          var np = this.getAttribute('data-mmp-pick-prov') || '';
          var nm = this.getAttribute('data-mmp-pick-model') || '';
          if (np === '__custom__') commitPick('', nm, true);
          else commitPick(np, nm, false);
        };
      }
    };

    shell.renderRail();
    renderList('all', '');
  }
`;
