export const ADMIN_UI_CAP_VOICE_MEDIA_EVENTS_JS = `
  function persistMediaSectionQuiet(secKey, toastLabel) {
    var payload = {};
    payload[secKey] = buildMediaSectionPayload(secKey);
    return api('/media-config', { method: 'PUT', body: JSON.stringify(payload) }).then(function (resp) {
      if (resp && resp.config && typeof resp.config === 'object') {
        state.mediaConfig = resp.config;
      }
      if (state.mediaPendingApiKeys) {
        Object.keys(state.mediaPendingApiKeys).forEach(function (k) {
          if (k.indexOf(secKey + ':') === 0) delete state.mediaPendingApiKeys[k];
        });
      }
      state.mediaDirty = false;
      if (toastLabel) toast(toastLabel, 'success');
      render();
    }).catch(function (err) {
      state.mediaDirty = true;
      toast((err && err.message) || t('保存失败，请点击右上角保存配置', 'Failed to save; please click Save'), 'danger');
      render();
    });
  }

  function bindMediaEvents() {
    var goModelsBtn = document.getElementById('goModelsFromMediaBtn');
    if (goModelsBtn) {
      goModelsBtn.onclick = function () {
        state.modelsSubTab = 'providers';
        state.commonProvCat = 'media';
        navigate('models');
      };
    }

    var addCustomMediaProvBtn = document.getElementById('addCustomProvFromMediaBtn');
    if (addCustomMediaProvBtn) {
      addCustomMediaProvBtn.onclick = function () {
        openProviderModal(null, {
          onSaved: function (savedProv) {
            if (state.mediaExpandedKey) {
              var act = getActiveMediaConn(state.mediaExpandedKey);
              applyUnifiedProviderToConn(state.mediaExpandedKey, act.conn, savedProv);
              mirrorUiPrimaryToSection(act.sec);
              persistMediaSectionQuiet(state.mediaExpandedKey, t('已绑定自定义供应商 ', 'Bound custom provider ') + (savedProv.name || savedProv.id));
            } else {
              render();
            }
          }
        });
      };
    }

    var scBtns = document.querySelectorAll('[data-media-shortcut]');
    for (var sci = 0; sci < scBtns.length; sci++) {
      scBtns[sci].onclick = function () {
        var scObj = getMediaShortcutPresetById(this.getAttribute('data-media-shortcut') || '');
        if (scObj) openMediaShortcutModal(scObj);
      };
    }

    var markMediaDirty = function () {
      state.mediaDirty = true;
      var sb = document.getElementById('saveMediaBtn');
      if (sb) sb.textContent = t('保存配置', 'Save Settings') + ' *';
    };

    var stopEls = document.querySelectorAll('[data-stop-expand]');
    for (var se = 0; se < stopEls.length; se++) {
      stopEls[se].onclick = function (ev) {
        if (ev && ev.stopPropagation) ev.stopPropagation();
      };
    }

    // Accordion expand / collapse
    var expHeaders = document.querySelectorAll('[data-media-expand]');
    for (var eh = 0; eh < expHeaders.length; eh++) {
      expHeaders[eh].onclick = function () {
        var nextKey = this.getAttribute('data-media-expand') || '';
        syncActiveMediaEditorToState();
        state.mediaExpandedKey = state.mediaExpandedKey === nextKey ? '' : nextKey;
        if (state.mediaExpandedKey) {
          getActiveMediaConn(state.mediaExpandedKey);
        }
        render();
      };
    }

    // Section master enable switches in header
    var secSwitches = document.querySelectorAll('[data-media-sec-switch]');
    for (var ss = 0; ss < secSwitches.length; ss++) {
      (function (wrap) {
        var secKey = wrap.getAttribute('data-media-sec-switch');
        var chkEl = wrap.querySelector('input[type="checkbox"]');
        if (!chkEl) return;
        chkEl.onchange = function (ev) {
          if (ev && ev.stopPropagation) ev.stopPropagation();
          syncActiveMediaEditorToState();
          var mc = state.mediaConfig = state.mediaConfig || {};
          var sec = mc[secKey] = mc[secKey] || {};
          ensureUiSectionConnections(sec, secKey);
          sec.enabled = chkEl.checked;
          markMediaDirty();
          persistMediaSectionQuiet(secKey, chkEl.checked ? t('已启用', 'Enabled') : t('已停用', 'Disabled'));
        };
      })(secSwitches[ss]);
    }

    // Promote connection helper
    var promoteConn = function (secKey, connId, autoSave) {
      syncActiveMediaEditorToState();
      var mc = state.mediaConfig = state.mediaConfig || {};
      var sec = mc[secKey] = mc[secKey] || {};
      var conns = ensureUiSectionConnections(sec, secKey);
      var idx = -1;
      for (var i = 0; i < conns.length; i++) {
        if (conns[i].id === connId) { idx = i; break; }
      }
      if (idx <= 0) return;
      var moved = conns.splice(idx, 1)[0];
      moved.enabled = true;
      conns.unshift(moved);
      mirrorUiPrimaryToSection(sec);
      state.mediaSelectedConnId = state.mediaSelectedConnId || {};
      state.mediaSelectedConnId[secKey] = moved.id;
      var providers = (state.modelResp && state.modelResp.config && state.modelResp.config.providers) || [];
      var label = getConnDisplayTitle(secKey, moved, providers);
      markMediaDirty();
      if (autoSave) {
        persistMediaSectionQuiet(secKey, t('已切换主选为 ', 'Switched primary to ') + label);
      } else {
        render();
      }
    };

    // Quick-switch pills in collapsed header
    var qBtns = document.querySelectorAll('[data-media-quick-switch]');
    for (var qb = 0; qb < qBtns.length; qb++) {
      qBtns[qb].onclick = function (ev) {
        if (ev && ev.stopPropagation) ev.stopPropagation();
        var secKey = this.getAttribute('data-media-quick-switch');
        var connId = this.getAttribute('data-conn-id');
        promoteConn(secKey, connId, true);
      };
    }

    // Set primary button in connection list
    var spBtns = document.querySelectorAll('[data-media-set-primary]');
    for (var sp = 0; sp < spBtns.length; sp++) {
      spBtns[sp].onclick = function (ev) {
        if (ev && ev.stopPropagation) ev.stopPropagation();
        promoteConn(this.getAttribute('data-media-set-primary'), this.getAttribute('data-conn-id'), true);
      };
    }

    // Select connection row to edit
    var selRows = document.querySelectorAll('[data-media-select-conn]');
    for (var sr = 0; sr < selRows.length; sr++) {
      selRows[sr].onclick = function () {
        var secKey = this.getAttribute('data-media-select-conn');
        var connId = this.getAttribute('data-conn-id');
        syncActiveMediaEditorToState();
        state.mediaSelectedConnId = state.mediaSelectedConnId || {};
        state.mediaSelectedConnId[secKey] = connId;
        render();
      };
    }

    // Add new connection
    var addBtns = document.querySelectorAll('[data-media-add-conn]');
    for (var ab = 0; ab < addBtns.length; ab++) {
      addBtns[ab].onclick = function (ev) {
        if (ev && ev.stopPropagation) ev.stopPropagation();
        var secKey = this.getAttribute('data-media-add-conn');
        syncActiveMediaEditorToState();
        var mc = state.mediaConfig = state.mediaConfig || {};
        var sec = mc[secKey] = mc[secKey] || {};
        var conns = ensureUiSectionConnections(sec, secKey);
        var newConn = mediaSectionDefaultConn(secKey);
        newConn.id = secKey + '-' + Date.now().toString(36) + '-' + (conns.length + 1);
        newConn.label = '';
        newConn.enabled = true;
        if (secKey === 'webSearch' && conns[0] && conns[0].provider === 'duckduckgo') {
          newConn.provider = 'tavily';
        }
        conns.push(newConn);
        state.mediaSelectedConnId = state.mediaSelectedConnId || {};
        state.mediaSelectedConnId[secKey] = newConn.id;
        markMediaDirty();
        render();
      };
    }

    // Move connection up / down
    var mvBtns = document.querySelectorAll('[data-media-move-conn]');
    for (var mv = 0; mv < mvBtns.length; mv++) {
      mvBtns[mv].onclick = function (ev) {
        if (ev && ev.stopPropagation) ev.stopPropagation();
        var secKey = this.getAttribute('data-media-move-conn');
        var connId = this.getAttribute('data-conn-id');
        var dir = this.getAttribute('data-dir');
        syncActiveMediaEditorToState();
        var mc = state.mediaConfig = state.mediaConfig || {};
        var sec = mc[secKey] = mc[secKey] || {};
        var conns = ensureUiSectionConnections(sec, secKey);
        var idx = -1;
        for (var i = 0; i < conns.length; i++) {
          if (conns[i].id === connId) { idx = i; break; }
        }
        if (idx === -1) return;
        var target = dir === 'up' ? idx - 1 : idx + 1;
        if (target < 0 || target >= conns.length) return;
        var tmp = conns[idx];
        conns[idx] = conns[target];
        conns[target] = tmp;
        mirrorUiPrimaryToSection(sec);
        markMediaDirty();
        render();
      };
    }

    // Toggle individual connection enabled
    var tgBtns = document.querySelectorAll('[data-media-toggle-conn]');
    for (var tg = 0; tg < tgBtns.length; tg++) {
      tgBtns[tg].onclick = function (ev) {
        if (ev && ev.stopPropagation) ev.stopPropagation();
        var secKey = this.getAttribute('data-media-toggle-conn');
        var connId = this.getAttribute('data-conn-id');
        syncActiveMediaEditorToState();
        var mc = state.mediaConfig = state.mediaConfig || {};
        var sec = mc[secKey] = mc[secKey] || {};
        var conns = ensureUiSectionConnections(sec, secKey);
        for (var i = 0; i < conns.length; i++) {
          if (conns[i].id === connId) {
            conns[i].enabled = conns[i].enabled === false ? true : false;
            break;
          }
        }
        markMediaDirty();
        render();
      };
    }

    // Delete connection
    var delConnBtns = document.querySelectorAll('[data-media-del-conn]');
    for (var dc = 0; dc < delConnBtns.length; dc++) {
      delConnBtns[dc].onclick = function (ev) {
        if (ev && ev.stopPropagation) ev.stopPropagation();
        var secKey = this.getAttribute('data-media-del-conn');
        var connId = this.getAttribute('data-conn-id');
        syncActiveMediaEditorToState();
        var mc = state.mediaConfig = state.mediaConfig || {};
        var sec = mc[secKey] = mc[secKey] || {};
        var conns = ensureUiSectionConnections(sec, secKey);
        if (conns.length <= 1) return;
        sec.connections = conns.filter(function (c) { return c.id !== connId; });
        mirrorUiPrimaryToSection(sec);
        if (state.mediaSelectedConnId && state.mediaSelectedConnId[secKey] === connId) {
          state.mediaSelectedConnId[secKey] = sec.connections[0].id;
        }
        if (state.mediaPendingApiKeys) delete state.mediaPendingApiKeys[secKey + ':' + connId];
        markMediaDirty();
        render();
      };
    }

    // Track edits in active editor inputs
    var activeKey = state.mediaExpandedKey;
    if (activeKey) {
      var unifiedSel = document.getElementById('mcUnifiedProvSelect');
      if (unifiedSel) {
        unifiedSel.onchange = function () {
          syncActiveMediaEditorToState();
          var act = getActiveMediaConn(activeKey);
          var conn = act.conn;
          var nextPid = unifiedSel.value || '';
          var provs = (state.modelResp && state.modelResp.config && state.modelResp.config.providers) || [];
          var pObj = nextPid ? (provs.find(function (p) { return p.id === nextPid; }) || null) : null;
          applyUnifiedProviderToConn(activeKey, conn, pObj);
          if (act.index === 0 && pObj) act.sec.enabled = true;
          mirrorUiPrimaryToSection(act.sec);
          state.mediaAdvOpen = state.mediaAdvOpen || {};
          state.mediaAdvOpen[activeKey + ':' + conn.id] = false;
          persistMediaSectionQuiet(activeKey, pObj ? (t('已切换供应商为 ', 'Switched provider to ') + (pObj.name || pObj.id)) : t('已切换为默认', 'Switched to default'));
        };
      }
      var editUnifiedBtn = document.getElementById('mcEditUnifiedProvBtn');
      if (editUnifiedBtn) {
        editUnifiedBtn.onclick = function () {
          syncActiveMediaEditorToState();
          var act = getActiveMediaConn(activeKey);
          var provs = (state.modelResp && state.modelResp.config && state.modelResp.config.providers) || [];
          var pObj = act.conn.providerId ? provs.find(function (p) { return p.id === act.conn.providerId; }) : null;
          if (!pObj) return;
          openProviderModal(pObj, {
            onSaved: function (savedProv) {
              var actNow = getActiveMediaConn(activeKey);
              applyUnifiedProviderToConn(activeKey, actNow.conn, savedProv);
              mirrorUiPrimaryToSection(actNow.sec);
              persistMediaSectionQuiet(activeKey, t('已同步更新供应商配置', 'Synced updated provider settings'));
            }
          });
        };
      }
      var newUnifiedBtn = document.getElementById('mcNewUnifiedProvBtn');
      if (newUnifiedBtn) {
        newUnifiedBtn.onclick = function () {
          syncActiveMediaEditorToState();
          openProviderModal(null, {
            onSaved: function (savedProv) {
              var actNow = getActiveMediaConn(activeKey);
              applyUnifiedProviderToConn(activeKey, actNow.conn, savedProv);
              mirrorUiPrimaryToSection(actNow.sec);
              persistMediaSectionQuiet(activeKey, t('已添加并绑定供应商 ', 'Added & bound provider ') + (savedProv.name || savedProv.id));
            }
          });
        };
      }
      var promoteLegacyBtn = document.getElementById('mcPromoteLegacyBtn');
      if (promoteLegacyBtn) {
        promoteLegacyBtn.onclick = async function () {
          syncActiveMediaEditorToState();
          var act = getActiveMediaConn(activeKey);
          promoteLegacyBtn.disabled = true;
          try {
            var res = await api('/media-config/promote-provider', {
              method: 'POST',
              body: JSON.stringify({ kind: activeKey, connectionId: act.conn.id })
            });
            if (res && res.config) state.mediaConfig = res.config;
            if (res && res.modelConfig && state.modelResp) state.modelResp.config = res.modelConfig;
            toast(t('已转为统一供应商：', 'Promoted to unified provider: ') + (res.providerName || res.providerId || ''), 'success');
            render();
          } catch (err) {
            toast((err && err.message) || t('迁移失败', 'Promotion failed'), 'danger');
          } finally {
            promoteLegacyBtn.disabled = false;
          }
        };
      }

      var editorInputs = document.querySelectorAll('.media-conn-editor input, .media-conn-editor select');
      for (var ei = 0; ei < editorInputs.length; ei++) {
        var inpNode = editorInputs[ei];
        var idAttr = inpNode.id || '';
        if (idAttr === 'mcUnifiedProvSelect' || idAttr === 'ttsTestText' || idAttr === 'ttsFetchQueryInput' || idAttr === 'ttsVoiceSearchInput' || idAttr === 'imgTestPrompt' || idAttr === 'vidTestPrompt' || idAttr === 'wsTestQuery' || idAttr === 'sttTestFileInput' || idAttr === 'ttsFetchLangSelect') {
          continue;
        }
        inpNode.addEventListener('change', markMediaDirty);
      }
    }

    // Per-connection quick test button in connection list
    var tcBtns = document.querySelectorAll('[data-test-media-conn]');
    for (var tc = 0; tc < tcBtns.length; tc++) {
      tcBtns[tc].onclick = async function (ev) {
        if (ev && ev.stopPropagation) ev.stopPropagation();
        var secKey = this.getAttribute('data-test-media-conn');
        var connId = this.getAttribute('data-conn-id');
        syncActiveMediaEditorToState();
        var mc = state.mediaConfig || {};
        var sec = mc[secKey] || {};
        var conns = ensureUiSectionConnections(sec, secKey);
        var target = null;
        for (var i = 0; i < conns.length; i++) {
          if (conns[i].id === connId) { target = conns[i]; break; }
        }
        if (!target) return;
        state.mediaConnTestResults = state.mediaConnTestResults || {};
        state.mediaConnTestResults[secKey + ':' + connId] = { testing: true };
        render();
        try {
          var res = await api('/media-config/test', {
            method: 'POST',
            body: JSON.stringify({
              kind: secKey,
              service: secKey,
              connectionId: connId,
              config: buildSingleConnPayload(secKey, target)
            })
          });
          state.mediaConnTestResults[secKey + ':' + connId] = {
            ok: Boolean(res && res.ok !== false),
            latencyMs: res && res.latencyMs,
            error: res && (res.error || res.message)
          };
        } catch (err) {
          state.mediaConnTestResults[secKey + ':' + connId] = { ok: false, error: (err && err.message) || 'Error' };
        }
        render();
      };
    }

    var inlineSaveBtns = document.querySelectorAll('[data-save-media-inline]');
    for (var isb = 0; isb < inlineSaveBtns.length; isb++) {
      inlineSaveBtns[isb].onclick = function () {
        var sk = this.getAttribute('data-save-media-inline');
        syncActiveMediaEditorToState();
        persistMediaSectionQuiet(sk, t('语音与媒体配置已保存', 'Media settings saved'));
      };
    }

    var mediaPickerBtns = document.querySelectorAll('[data-media-model-picker]');
    for (var mpb = 0; mpb < mediaPickerBtns.length; mpb++) {
      mediaPickerBtns[mpb].onclick = function () {
        var btnEl = this;
        var mod = btnEl.getAttribute('data-media-model-picker') || 'tts';
        var secKey = btnEl.getAttribute('data-media-picker-key') || (mod === 'realtime' ? 'realtimeVoice' : (mod === 'image' ? 'imageGen' : mod));
        openMediaModelPickerPopover(btnEl, {
          modality: mod,
          onSelect: function (nextProvId, nextModelId, isCustom) {
            syncActiveMediaEditorToState();
            var act = getActiveMediaConn(secKey);
            var conn = act.conn;
            var isPrimary = act.index === 0;
            state.mediaAdvOpen = state.mediaAdvOpen || {};
            var advKey = secKey + ':' + conn.id;
            if (isCustom) {
              conn.providerId = '';
              conn.providerName = '';
              conn.oauthAccountId = '';
              state.mediaAdvOpen[advKey] = true;
              state.mediaDirty = true;
              render();
              return;
            }
            if (!nextProvId) {
              applyUnifiedProviderToConn(secKey, conn, null);
              state.mediaAdvOpen[advKey] = false;
              state.mediaAdvOpen[secKey] = false;
              if (state.mediaPendingApiKeys) delete state.mediaPendingApiKeys[advKey];
            } else {
              var provs = (state.modelResp && state.modelResp.config && state.modelResp.config.providers) || [];
              var pObj = provs.find(function (p) { return p.id === nextProvId; }) || null;
              applyUnifiedProviderToConn(secKey, conn, pObj, nextModelId);
              state.mediaAdvOpen[advKey] = false;
              state.mediaAdvOpen[secKey] = false;
              if (state.mediaPendingApiKeys) delete state.mediaPendingApiKeys[advKey];
              if (isPrimary) act.sec.enabled = true;
            }
            mirrorUiPrimaryToSection(act.sec);
            state.mediaTestResults = state.mediaTestResults || {};
            delete state.mediaTestResults[secKey];
            if (state.mediaConnTestResults) delete state.mediaConnTestResults[advKey];
            var pList = (state.modelResp && state.modelResp.config && state.modelResp.config.providers) || [];
            var toastLabel = !nextProvId
              ? t('已切换为内置默认', 'Switched to built-in default')
              : t('已切换为 ', 'Switched to ') + getConnDisplayTitle(secKey, conn, pList) + (conn.model ? (' · ' + conn.model) : '');
            persistMediaSectionQuiet(secKey, toastLabel);
          }
        });
      };
    }

    var advToggles = document.querySelectorAll('[data-toggle-media-adv]');
    for (var at = 0; at < advToggles.length; at++) {
      advToggles[at].onclick = function () {
        var k = this.getAttribute('data-toggle-media-adv');
        syncActiveMediaEditorToState();
        state.mediaAdvOpen = state.mediaAdvOpen || {};
        state.mediaAdvOpen[k] = !state.mediaAdvOpen[k];
        render();
      };
    }

    var modelChips = document.querySelectorAll('[data-pick-media-model]');
    for (var mcIdx = 0; mcIdx < modelChips.length; mcIdx++) {
      modelChips[mcIdx].onclick = function () {
        var inpId = this.getAttribute('data-pick-media-model');
        var valStr = this.getAttribute('data-media-model-val');
        var inpEl = document.getElementById(inpId);
        if (inpEl) inpEl.value = valStr;
        var siblings = document.querySelectorAll('[data-pick-media-model="' + inpId + '"]');
        for (var s = 0; s < siblings.length; s++) {
          siblings[s].classList.toggle('active', siblings[s].getAttribute('data-media-model-val') === valStr);
        }
      };
    }

    var langSelEl = document.getElementById('ttsFetchLangSelect');
    if (langSelEl) {
      langSelEl.onchange = function () { state.ttsFetchLang = langSelEl.value; };
    }
    var fqEl = document.getElementById('ttsFetchQueryInput');
    if (fqEl) {
      fqEl.oninput = function () { state.ttsFetchQuery = fqEl.value; };
    }
    var ttsTxtEl = document.getElementById('ttsTestText');
    if (ttsTxtEl) {
      ttsTxtEl.oninput = function () { state.ttsTestText = ttsTxtEl.value; };
    }
    var imgPrEl = document.getElementById('imgTestPrompt');
    if (imgPrEl) {
      imgPrEl.oninput = function () { state.imgTestPrompt = imgPrEl.value; };
    }
    var wsQEl = document.getElementById('wsTestQuery');
    if (wsQEl) {
      wsQEl.oninput = function () { state.wsTestQuery = wsQEl.value; };
    }

    var getTtsConnNow = function () {
      syncActiveMediaEditorToState();
      var act = getActiveMediaConn('tts');
      return { id: act.conn.id, payload: buildSingleConnPayload('tts', act.conn) };
    };
    var getTtsCacheKeyNow = function (ttsPayload) {
      return resolveUiTtsCacheKey(ttsPayload);
    };

    var syncTtsPlayButtons = function () {
      var btns = document.querySelectorAll('[data-play-tts-voice]');
      for (var bi = 0; bi < btns.length; bi++) {
        var bvid = btns[bi].getAttribute('data-play-tts-voice') || '';
        var isP = Boolean(state.ttsPlayingVoiceId && state.ttsPlayingVoiceId === bvid);
        var isL = Boolean(state.ttsLoadingVoiceId && state.ttsLoadingVoiceId === bvid);
        btns[bi].classList.toggle('playing', isP);
        btns[bi].classList.toggle('loading', isL);
        btns[bi].innerHTML = isL ? '&#8230;' : (isP ? '&#9632;' : '&#9654;');
        btns[bi].setAttribute('title', isP ? t('停止试听', 'Stop') : (isL ? t('合成中...', 'Synthesizing...') : t('试听', 'Preview')));
      }
      var curBtn = document.getElementById('ttsPlayCurrentBtn');
      if (curBtn) {
        if (state.ttsLoadingVoiceId) {
          curBtn.disabled = true;
          curBtn.textContent = t('合成中...', 'Synthesizing...');
        } else {
          curBtn.disabled = false;
          curBtn.textContent = t('试听当前音色', 'Preview Voice');
        }
      }
    };

    var updateTtsAudioSlot = function (shouldAutoPlay) {
      var slot = document.getElementById('ttsAudioSlot');
      if (!slot) return;
      slot.innerHTML = renderTtsAudioSlotHtml();
      enhanceCustomControls(slot);
      var el = document.getElementById('ttsPreviewAudioEl');
      if (!el) return;
      el.onplay = function () {
        if (state.ttsAudioPreview && state.ttsAudioPreview.voiceId) {
          state.ttsPlayingVoiceId = state.ttsAudioPreview.voiceId;
          syncTtsPlayButtons();
        }
      };
      el.onpause = function () {
        if (!el.ended) {
          state.ttsPlayingVoiceId = '';
          syncTtsPlayButtons();
        }
      };
      el.onended = function () {
        state.ttsPlayingVoiceId = '';
        syncTtsPlayButtons();
      };
      if (shouldAutoPlay) {
        try {
          var p = el.play();
          if (p && p.catch) p.catch(function () {});
        } catch (ep) {}
      }
    };

    var updateSttResultSlot = function () {
      var slot = document.getElementById('sttResultSlot');
      if (slot) slot.innerHTML = renderSttResultHtml();
    };
    var updateImgResultSlot = function () {
      var slot = document.getElementById('imgResultSlot');
      if (slot) slot.innerHTML = renderImgResultHtml();
    };
    var updateVidResultSlot = function () {
      var slot = document.getElementById('vidResultSlot');
      if (slot) slot.innerHTML = renderVidResultHtml();
    };
    var updateWsResultSlot = function () {
      var slot = document.getElementById('wsResultSlot');
      if (slot) slot.innerHTML = renderWsResultHtml();
    };

    var vidPrEl = document.getElementById('vidTestPrompt');
    if (vidPrEl) {
      vidPrEl.oninput = function () { state.vidTestPrompt = vidPrEl.value; };
    }

    var vidGenBtn = document.getElementById('vidGenTestBtn');
    if (vidGenBtn) {
      vidGenBtn.onclick = async function () {
        if (vidGenBtn.disabled) return;
        syncActiveMediaEditorToState();
        var act = getActiveMediaConn('videoGen');
        var vPayload = buildSingleConnPayload('videoGen', act.conn);
        var prompt = (document.getElementById('vidTestPrompt') && document.getElementById('vidTestPrompt').value.trim()) || state.vidTestPrompt || t('阳光洒在海面上的缓慢航拍镜头', 'Slow aerial drone shot over a sunlit ocean');
        state.vidTestPrompt = prompt;
        vidGenBtn.disabled = true;
        vidGenBtn.textContent = t('生成中...', 'Generating...');
        state.vidTestResult = { loading: true };
        updateVidResultSlot();
        try {
          var res = await api('/media-config/test-video', {
            method: 'POST',
            body: JSON.stringify({
              connectionId: act.conn.id,
              prompt: prompt,
              duration: vPayload.duration,
              resolution: vPayload.resolution,
              aspectRatio: vPayload.aspectRatio,
              config: vPayload
            })
          });
          state.vidTestResult = res;
        } catch (err) {
          state.vidTestResult = { ok: false, error: (err && err.message) || t('视频生成失败', 'Video generation failed') };
        } finally {
          var btnNow = document.getElementById('vidGenTestBtn');
          if (btnNow) { btnNow.disabled = false; btnNow.textContent = t('生成测试视频', 'Generate'); }
          updateVidResultSlot();
        }
      };
    }

    var stopActiveTtsAudio = function () {
      var el = document.getElementById('ttsPreviewAudioEl');
      if (el) {
        try { el.pause(); el.currentTime = 0; } catch (e) {}
      }
      state.ttsPlayingVoiceId = '';
    };

    var playVoicePreview = async function (voiceId, voiceName, directPreviewUrl) {
      var tc = getTtsConnNow();
      var txt = (document.getElementById('ttsTestText') && document.getElementById('ttsTestText').value.trim()) || state.ttsTestText || t('你好，欢迎使用 RokBot 语音合成，当前正在试听音色效果。', 'Hello, welcome to RokBot text-to-speech. This is a voice preview.');
      state.ttsTestText = txt;
      if (voiceId && state.ttsPlayingVoiceId === voiceId && !state.ttsLoadingVoiceId) {
        stopActiveTtsAudio();
        syncTtsPlayButtons();
        return;
      }
      if (voiceId && state.ttsLoadingVoiceId === voiceId) return;
      stopActiveTtsAudio();
      if (state._ttsAbortCtrl) {
        try { state._ttsAbortCtrl.abort(); } catch (ea) {}
      }
      var ctrl = (typeof AbortController === 'function') ? new AbortController() : null;
      state._ttsAbortCtrl = ctrl;
      var seq = (state._ttsPreviewSeq = (state._ttsPreviewSeq || 0) + 1);
      if (directPreviewUrl && !voiceId) {
        state.ttsLoadingVoiceId = '';
        state.ttsPlayingVoiceId = '';
        state.ttsAudioPreview = { src: directPreviewUrl, label: voiceName || t('样本试听', 'Sample'), voiceId: '' };
        updateTtsAudioSlot(true);
        syncTtsPlayButtons();
        return;
      }
      state._ttsPreviewCache = state._ttsPreviewCache || {};
      var cacheKey = [tc.payload.providerId || '', tc.payload.model || '', tc.payload.speed || 1, voiceId || '', txt].join('|');
      if (state._ttsPreviewCache[cacheKey]) {
        state.ttsLoadingVoiceId = '';
        state.ttsAudioPreview = Object.assign({}, state._ttsPreviewCache[cacheKey], { voiceId: voiceId || '' });
        state.ttsPlayingVoiceId = voiceId || '';
        updateTtsAudioSlot(true);
        syncTtsPlayButtons();
        return;
      }
      state.ttsLoadingVoiceId = voiceId || '__default__';
      state.ttsAudioPreview = { loading: true, label: voiceName || voiceId || t('默认音色', 'Default') };
      updateTtsAudioSlot(false);
      syncTtsPlayButtons();
      try {
        var res = await api('/media-config/test-tts', {
          method: 'POST',
          signal: ctrl ? ctrl.signal : undefined,
          body: JSON.stringify({
            connectionId: tc.id,
            text: txt,
            voice: voiceId || undefined,
            referenceId: voiceId || undefined,
            config: tc.payload
          })
        });
        if (seq !== state._ttsPreviewSeq) return;
        if (res && res.ok && res.audioBase64) {
          var ct = res.contentType || 'audio/mpeg';
          var entry = {
            src: 'data:' + ct + ';base64,' + res.audioBase64,
            label: (voiceName || voiceId || res.voice || t('默认音色', 'Default')) + (res.model ? (' · ' + res.model) : ''),
            latencyMs: res.latencyMs,
            bytes: res.bytes
          };
          state._ttsPreviewCache[cacheKey] = entry;
          state.ttsLoadingVoiceId = '';
          state.ttsPlayingVoiceId = voiceId || '';
          state.ttsAudioPreview = Object.assign({}, entry, { voiceId: voiceId || '' });
          updateTtsAudioSlot(true);
        } else if (directPreviewUrl) {
          state.ttsLoadingVoiceId = '';
          state.ttsPlayingVoiceId = voiceId || '';
          state.ttsAudioPreview = {
            src: directPreviewUrl,
            label: (voiceName || voiceId) + t('（官方样本）', ' (sample)'),
            voiceId: voiceId || ''
          };
          updateTtsAudioSlot(true);
        } else {
          state.ttsLoadingVoiceId = '';
          state.ttsPlayingVoiceId = '';
          state.ttsAudioPreview = { error: (res && res.error) || t('试听合成失败', 'Preview synthesis failed') };
          updateTtsAudioSlot(false);
        }
      } catch (err) {
        if (seq !== state._ttsPreviewSeq) return;
        if (err && err.name === 'AbortError') return;
        state.ttsLoadingVoiceId = '';
        if (directPreviewUrl) {
          state.ttsPlayingVoiceId = voiceId || '';
          state.ttsAudioPreview = { src: directPreviewUrl, label: (voiceName || voiceId) + t('（官方样本）', ' (sample)'), voiceId: voiceId || '' };
          updateTtsAudioSlot(true);
        } else {
          state.ttsPlayingVoiceId = '';
          state.ttsAudioPreview = { error: (err && err.message) || t('试听合成失败', 'Preview synthesis failed') };
          updateTtsAudioSlot(false);
        }
      } finally {
        if (seq === state._ttsPreviewSeq) {
          state.ttsLoadingVoiceId = '';
          if (state._ttsAbortCtrl === ctrl) state._ttsAbortCtrl = null;
          syncTtsPlayButtons();
        }
      }
    };

    var ttsPlayCurBtn = document.getElementById('ttsPlayCurrentBtn');
    if (ttsPlayCurBtn) {
      ttsPlayCurBtn.onclick = function () {
        var vEl = document.getElementById('mcTtsVoice');
        var vid = vEl ? vEl.value.trim() : '';
        var act = getActiveMediaConn('tts');
        var savedList = getSavedTtsVoicesForConn(act.sec, act.conn);
        var matched = savedList.find(function (v) { return v.id === vid || v.referenceId === vid || v.voice === vid; });
        playVoicePreview(vid, matched ? matched.name : (vid || t('当前音色', 'Current voice')), '');
      };
    }

    var toggleManageBtn = document.getElementById('ttsToggleManageVoicesBtn');
    if (toggleManageBtn) {
      toggleManageBtn.onclick = function () {
        syncActiveMediaEditorToState();
        state.ttsEditVoicesMode = !state.ttsEditVoicesMode;
        render();
      };
    }

    var manualIdInp = document.getElementById('ttsManualVoiceId');
    if (manualIdInp) {
      manualIdInp.oninput = function () { state.ttsManualVoiceId = manualIdInp.value; };
    }
    var manualNameInp = document.getElementById('ttsManualVoiceName');
    if (manualNameInp) {
      manualNameInp.oninput = function () { state.ttsManualVoiceName = manualNameInp.value; };
    }
    var addManualVoiceBtn = document.getElementById('ttsAddManualVoiceBtn');
    if (addManualVoiceBtn) {
      addManualVoiceBtn.onclick = async function () {
        var vid = (document.getElementById('ttsManualVoiceId') && document.getElementById('ttsManualVoiceId').value.trim()) || '';
        var vname = (document.getElementById('ttsManualVoiceName') && document.getElementById('ttsManualVoiceName').value.trim()) || vid;
        if (!vid) {
          toast(t('请先输入 Voice ID / Reference ID', 'Enter a Voice ID / Reference ID first'), 'warning');
          return;
        }
        addManualVoiceBtn.disabled = true;
        var tc = getTtsConnNow();
        var ck = getTtsCacheKeyNow(tc.payload);
        var provName = tc.payload.provider || 'openai';
        try {
          var resp = await api('/media-config/voices/save', {
            method: 'POST',
            body: JSON.stringify({
              cacheKey: ck,
              providerId: tc.payload.providerId || undefined,
              provider: provName,
              mode: 'merge',
              voices: [{ id: vid, referenceId: vid, voice: vid, name: vname, provider: provName, isSelf: true }]
            })
          });
          state.mediaVoicesCache = state.mediaVoicesCache || {};
          state.mediaVoicesCache[resp.cacheKey || ck] = { cacheKey: resp.cacheKey || ck, provider: provName, voices: resp.voices || [], fetchedAtMs: resp.fetchedAtMs || Date.now() };
          var act = getActiveMediaConn('tts');
          act.sec.voiceCandidates = resp.voices || [];
          act.conn.voice = vid;
          act.conn.referenceId = vid;
          mirrorUiPrimaryToSection(act.sec);
          state.ttsManualVoiceId = '';
          state.ttsManualVoiceName = '';
          state.ttsFetchNotice = '';
          toast(t('已保存音色：' + vname, 'Saved voice: ' + vname), 'success');
          render();
        } catch (err) {
          toast((err && err.message) || t('保存音色失败', 'Failed to save voice'), 'danger');
        } finally {
          addManualVoiceBtn.disabled = false;
        }
      };
    }

    var playBtns = document.querySelectorAll('[data-play-tts-voice]');
    for (var plIdx = 0; plIdx < playBtns.length; plIdx++) {
      playBtns[plIdx].onclick = function (ev) {
        if (ev && ev.stopPropagation) ev.stopPropagation();
        playVoicePreview(this.getAttribute('data-play-tts-voice') || '', this.getAttribute('data-play-tts-name') || '', this.getAttribute('data-play-tts-url') || '');
      };
    }

    var delBtns = document.querySelectorAll('[data-remove-tts-voice]');
    for (var dlIdx = 0; dlIdx < delBtns.length; dlIdx++) {
      delBtns[dlIdx].onclick = async function (ev) {
        if (ev && ev.stopPropagation) ev.stopPropagation();
        var vid = this.getAttribute('data-remove-tts-voice') || '';
        var vname = this.getAttribute('data-remove-tts-name') || vid;
        if (!vid) return;
        confirmModal({
          title: t('移除已保存音色', 'Remove Saved Voice'),
          message: t('确定从已保存列表中移除音色「' + vname + '」吗？', 'Remove voice "' + vname + '" from saved list?'),
          confirmLabel: t('移除', 'Remove'),
          cancelLabel: t('取消', 'Cancel'),
          danger: true,
          onConfirm: async function () {
            var tc = getTtsConnNow();
            var ck = getTtsCacheKeyNow(tc.payload);
            var provName = tc.payload.provider || 'openai';
            try {
              var resp = await api('/media-config/voices/save', {
                method: 'POST',
                body: JSON.stringify({
                  cacheKey: ck,
                  providerId: tc.payload.providerId || undefined,
                  provider: provName,
                  mode: 'remove',
                  voiceId: vid
                })
              });
              state.mediaVoicesCache = state.mediaVoicesCache || {};
              state.mediaVoicesCache[resp.cacheKey || ck] = { cacheKey: resp.cacheKey || ck, provider: provName, voices: resp.voices || [], fetchedAtMs: resp.fetchedAtMs || Date.now() };
              var act = getActiveMediaConn('tts');
              act.sec.voiceCandidates = resp.voices || [];
              toast(t('已移除音色：' + vname, 'Removed: ' + vname), 'info');
              render();
            } catch (err) {
              toast((err && err.message) || t('移除失败', 'Remove failed'), 'danger');
            }
          }
        });
      };
    }

    var fetchVoicesBtn = document.getElementById('fetchTtsVoicesBtn');
    if (fetchVoicesBtn) {
      fetchVoicesBtn.onclick = async function () {
        fetchVoicesBtn.disabled = true;
        var tc = getTtsConnNow();
        var langVal = document.getElementById('ttsFetchLangSelect') ? document.getElementById('ttsFetchLangSelect').value : (state.ttsFetchLang || 'zh');
        var qVal = document.getElementById('ttsFetchQueryInput') ? document.getElementById('ttsFetchQueryInput').value.trim() : (state.ttsFetchQuery || '');
        state.ttsFetchLang = langVal;
        state.ttsFetchQuery = qVal;
        try {
          var res = await api('/media-config/voices/fetch', {
            method: 'POST',
            body: JSON.stringify({
              providerId: tc.payload.providerId || undefined,
              provider: tc.payload.provider || undefined,
              baseUrl: tc.payload.baseUrl || undefined,
              apiKey: tc.payload.apiKey || undefined,
              model: tc.payload.model || undefined,
              scope: 'popular',
              language: langVal || undefined,
              query: qVal || undefined,
              sortBy: 'task_count',
              commit: false
            })
          });
          var list = Array.isArray(res.voices) ? res.voices : [];
          if (list.length === 0 && res.supportsManualInput) {
            state.ttsFetchedPreview = null;
            state.ttsFetchSelectedIds = {};
            state.ttsFetchNotice = t('当前模型/接口使用自定义音色 ID（未提供预设列表），请在上方直接输入任意 Voice ID 或在下方手动添加保存。', 'This model/provider uses custom Voice IDs (no preset list). Enter any Voice ID above or add it manually below.');
            toast(state.ttsFetchNotice, 'info');
          } else {
            state.ttsFetchNotice = '';
            state.ttsFetchedPreview = list;
            state.ttsFetchSelectedIds = {};
            toast(t('已获取 ' + state.ttsFetchedPreview.length + ' 个候选音色，请勾选后确认添加', 'Fetched ' + state.ttsFetchedPreview.length + ' candidates — select to append'), 'success');
          }
          render();
        } catch (err) {
          toast((err && err.message) || t('获取音色失败', 'Failed to fetch voices'), 'danger');
        } finally {
          fetchVoicesBtn.disabled = false;
        }
      };
    }

    var syncPreviewConfirmBtn = function () {
      var btn = document.getElementById('ttsPreviewConfirmBtn');
      if (!btn) return;
      var selMap = state.ttsFetchSelectedIds || {};
      var allChks = document.querySelectorAll('[data-tts-preview-chk]');
      var cnt = 0;
      for (var ci = 0; ci < allChks.length; ci++) {
        if (!allChks[ci].disabled && selMap[allChks[ci].getAttribute('data-tts-preview-chk') || '']) cnt++;
      }
      btn.disabled = cnt === 0;
      btn.textContent = t('确认添加到列表 (+' + cnt + ')', 'Add Selected (+' + cnt + ')');
    };
    var previewChks = document.querySelectorAll('[data-tts-preview-chk]');
    for (var pc = 0; pc < previewChks.length; pc++) {
      previewChks[pc].onchange = function () {
        var vid = this.getAttribute('data-tts-preview-chk') || '';
        state.ttsFetchSelectedIds = state.ttsFetchSelectedIds || {};
        state.ttsFetchSelectedIds[vid] = this.checked;
        syncPreviewConfirmBtn();
      };
    }
    var selAllBtn = document.getElementById('ttsPreviewSelectAllBtn');
    if (selAllBtn) {
      selAllBtn.onclick = function () {
        state.ttsFetchSelectedIds = {};
        var allChks = document.querySelectorAll('[data-tts-preview-chk]');
        for (var ci = 0; ci < allChks.length; ci++) {
          if (!allChks[ci].disabled) {
            allChks[ci].checked = true;
            state.ttsFetchSelectedIds[allChks[ci].getAttribute('data-tts-preview-chk') || ''] = true;
          }
        }
        syncPreviewConfirmBtn();
      };
    }
    var clrAllBtn = document.getElementById('ttsPreviewClearBtn');
    if (clrAllBtn) {
      clrAllBtn.onclick = function () {
        state.ttsFetchSelectedIds = {};
        var allChks = document.querySelectorAll('[data-tts-preview-chk]');
        for (var ci = 0; ci < allChks.length; ci++) {
          if (!allChks[ci].disabled) allChks[ci].checked = false;
        }
        syncPreviewConfirmBtn();
      };
    }
    var cancelPrevBtn = document.getElementById('ttsPreviewCancelBtn');
    if (cancelPrevBtn) {
      cancelPrevBtn.onclick = function () { state.ttsFetchedPreview = null; state.ttsFetchSelectedIds = {}; render(); };
    }
    var confirmPrevBtn = document.getElementById('ttsPreviewConfirmBtn');
    if (confirmPrevBtn) {
      confirmPrevBtn.onclick = async function () {
        var selMap = state.ttsFetchSelectedIds || {};
        var chosen = (state.ttsFetchedPreview || []).filter(function (v) { return Boolean(selMap[String(v.id || v.referenceId || v.voice || '')]); });
        if (chosen.length === 0) return;
        confirmPrevBtn.disabled = true;
        var tc = getTtsConnNow();
        var ck = getTtsCacheKeyNow(tc.payload);
        var provName = tc.payload.provider || 'openai';
        try {
          var resp = await api('/media-config/voices/save', {
            method: 'POST',
            body: JSON.stringify({
              cacheKey: ck,
              providerId: tc.payload.providerId || undefined,
              provider: provName,
              mode: 'merge',
              voices: chosen
            })
          });
          state.mediaVoicesCache = state.mediaVoicesCache || {};
          state.mediaVoicesCache[resp.cacheKey || ck] = { cacheKey: resp.cacheKey || ck, provider: provName, voices: resp.voices || [], fetchedAtMs: resp.fetchedAtMs || Date.now() };
          var act = getActiveMediaConn('tts');
          act.sec.voiceCandidates = resp.voices || [];
          state.ttsFetchedPreview = null;
          state.ttsFetchSelectedIds = {};
          toast(t('已新增 ' + (resp.addedCount || chosen.length) + ' 个音色（当前共 ' + (resp.totalCount || 0) + ' 个）', 'Added ' + (resp.addedCount || chosen.length) + ' voices (total ' + (resp.totalCount || 0) + ')'), 'success');
          render();
        } catch (err) {
          toast((err && err.message) || t('添加音色失败', 'Failed to save voices'), 'danger');
          confirmPrevBtn.disabled = false;
        }
      };
    }

    var scopeBtns = document.querySelectorAll('[data-tts-voice-scope]');
    for (var sb = 0; sb < scopeBtns.length; sb++) {
      scopeBtns[sb].onclick = function () {
        syncActiveMediaEditorToState();
        state.ttsVoiceScope = this.getAttribute('data-tts-voice-scope') || 'all';
        render();
      };
    }
    var vSearchEl = document.getElementById('ttsVoiceSearchInput');
    if (vSearchEl) {
      vSearchEl.oninput = function () {
        syncActiveMediaEditorToState();
        state.ttsVoiceQuery = vSearchEl.value;
        render();
        var rf = document.getElementById('ttsVoiceSearchInput');
        if (rf) { rf.focus(); try { rf.setSelectionRange(rf.value.length, rf.value.length); } catch (e) {} }
      };
    }
    var pickVoiceBtns = document.querySelectorAll('[data-pick-tts-voice]');
    for (var pv = 0; pv < pickVoiceBtns.length; pv++) {
      pickVoiceBtns[pv].onclick = function () {
        var vid = this.getAttribute('data-pick-tts-voice') || '';
        var nameEl = this.querySelector('.media-voice-chip-name');
        var vname = nameEl ? nameEl.textContent.trim() : vid;
        var inp = document.getElementById('mcTtsVoice');
        if (inp) inp.value = vid;
        var badge = document.getElementById('ttsSelectedVoiceBadge');
        if (badge) { badge.textContent = vname; badge.classList.toggle('hidden', !vname); }
        var act = getActiveMediaConn('tts');
        act.conn.voice = vid;
        act.conn.referenceId = vid;
        mirrorUiPrimaryToSection(act.sec);
        for (var s = 0; s < pickVoiceBtns.length; s++) {
          pickVoiceBtns[s].classList.toggle('active', pickVoiceBtns[s].getAttribute('data-pick-tts-voice') === vid);
        }
        markMediaDirty();
      };
    }

    var setSttBusy = function (busy) {
      var up = document.getElementById('sttUploadBtn');
      var lp = document.getElementById('sttAutoLoopBtn');
      if (up) up.disabled = busy;
      if (lp) lp.disabled = busy;
    };
    var submitSttBlob = async function (blob, filename) {
      syncActiveMediaEditorToState();
      var act = getActiveMediaConn('stt');
      var sttPayload = buildSingleConnPayload('stt', act.conn);
      state.sttTestResult = { loading: true, message: t('正在转码并识别音频...', 'Transcribing audio...') };
      setSttBusy(true);
      updateSttResultSlot();
      try {
        var sendBlob = blob;
        var sendName = filename || 'recording.wav';
        if (String(blob.type || '').indexOf('wav') === -1 && typeof (window.AudioContext || window.webkitAudioContext) === 'function') {
          try {
            var AC = window.AudioContext || window.webkitAudioContext;
            var actx = new AC();
            var ab = await blob.arrayBuffer();
            var decoded = await actx.decodeAudioData(ab);
            sendBlob = encodeAudioBufferToWav(decoded);
            sendName = 'recording.wav';
            try { actx.close(); } catch (ec) {}
          } catch (ed) {}
        }
        var dataUrl = await blobToBase64(sendBlob);
        var res = await api('/media-config/test-stt', {
          method: 'POST',
          body: JSON.stringify({
            connectionId: act.conn.id,
            audioBase64: dataUrl,
            mimeType: sendBlob.type || 'audio/wav',
            filename: sendName,
            config: sttPayload
          })
        });
        state.sttTestResult = res;
      } catch (err) {
        state.sttTestResult = { ok: false, error: (err && err.message) || t('识别失败', 'Transcription failed') };
      } finally {
        setSttBusy(false);
        updateSttResultSlot();
      }
    };
    var sttRecBtn = document.getElementById('sttRecordBtn');
    if (sttRecBtn) {
      sttRecBtn.onclick = async function () {
        if (state.sttRecording && state._sttRecorder) { try { state._sttRecorder.stop(); } catch (e) {} return; }
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
          toast(t('当前页面无法访问麦克风，请使用「上传音频」或「合成联动测试」', 'Microphone unavailable; use Upload or TTS Loopback'), 'warning');
          return;
        }
        try {
          var stream = await navigator.mediaDevices.getUserMedia({ audio: true });
          var chunks = [];
          var recorder = new MediaRecorder(stream);
          state._sttRecorder = recorder;
          state.sttRecording = true;
          state.sttRecSeconds = 0;
          var btnNow = document.getElementById('sttRecordBtn');
          if (btnNow) { btnNow.classList.add('recording'); btnNow.textContent = t('停止并识别 (0s)', 'Stop & Transcribe (0s)'); }
          if (state._sttRecTimer) clearInterval(state._sttRecTimer);
          state._sttRecTimer = setInterval(function () {
            state.sttRecSeconds = (state.sttRecSeconds || 0) + 1;
            var btn = document.getElementById('sttRecordBtn');
            if (btn && state.sttRecording) btn.textContent = t('停止并识别 (' + state.sttRecSeconds + 's)', 'Stop & Transcribe (' + state.sttRecSeconds + 's)');
          }, 1000);
          recorder.ondataavailable = function (ev) { if (ev.data && ev.data.size > 0) chunks.push(ev.data); };
          recorder.onstop = function () {
            state.sttRecording = false;
            if (state._sttRecTimer) { clearInterval(state._sttRecTimer); state._sttRecTimer = null; }
            var btnEnd = document.getElementById('sttRecordBtn');
            if (btnEnd) { btnEnd.classList.remove('recording'); btnEnd.textContent = t('录音识别', 'Record Audio'); }
            try { stream.getTracks().forEach(function (tr) { tr.stop(); }); } catch (e) {}
            var blob = new Blob(chunks, { type: recorder.mimeType || 'audio/webm' });
            state._sttRecorder = null;
            if (blob.size > 0) submitSttBlob(blob, 'mic.webm');
          };
          recorder.start();
        } catch (err) {
          state.sttRecording = false;
          var btnErr = document.getElementById('sttRecordBtn');
          if (btnErr) { btnErr.classList.remove('recording'); btnErr.textContent = t('录音识别', 'Record Audio'); }
          toast((err && err.message) || t('无法启动录音', 'Failed to start recording'), 'danger');
        }
      };
    }
    var sttUploadBtn = document.getElementById('sttUploadBtn');
    var sttFileInput = document.getElementById('sttTestFileInput');
    if (sttUploadBtn && sttFileInput) {
      sttUploadBtn.onclick = function () { sttFileInput.click(); };
      sttFileInput.onchange = function () {
        var f = sttFileInput.files && sttFileInput.files[0];
        if (!f) return;
        submitSttBlob(f, f.name);
        sttFileInput.value = '';
      };
    }
    var sttAutoBtn = document.getElementById('sttAutoLoopBtn');
    if (sttAutoBtn) {
      sttAutoBtn.onclick = async function () {
        syncActiveMediaEditorToState();
        var act = getActiveMediaConn('stt');
        var sttPayload = buildSingleConnPayload('stt', act.conn);
        state.sttTestResult = { loading: true, message: t('正在用 TTS 合成测试句并送入 STT 识别...', 'Generating TTS sample and transcribing via STT...') };
        setSttBusy(true);
        updateSttResultSlot();
        try {
          var res = await api('/media-config/test-stt', {
            method: 'POST',
            body: JSON.stringify({
              connectionId: act.conn.id,
              autoSampleText: t('你好，这是一段语音识别测试。', 'Hello, this is a speech recognition test.'),
              config: sttPayload
            })
          });
          state.sttTestResult = res;
        } catch (err) {
          state.sttTestResult = { ok: false, error: (err && err.message) || t('联动测试失败', 'Loopback test failed') };
        } finally {
          setSttBusy(false);
          updateSttResultSlot();
        }
      };
    }

    var imgGenBtn = document.getElementById('imgGenTestBtn');
    if (imgGenBtn) {
      imgGenBtn.onclick = async function () {
        if (imgGenBtn.disabled) return;
        syncActiveMediaEditorToState();
        var act = getActiveMediaConn('imageGen');
        var imgPayload = buildSingleConnPayload('imageGen', act.conn);
        var prompt = (document.getElementById('imgTestPrompt') && document.getElementById('imgTestPrompt').value.trim()) || state.imgTestPrompt || t('一只戴着墨镜在海边喝冰美式的柴犬，胶片摄影风格，阳光明媚，高清细节', 'A Shiba Inu wearing sunglasses drinking iced coffee on a sunny beach, film photography, crisp detail');
        state.imgTestPrompt = prompt;
        var elapsed = 0;
        imgGenBtn.disabled = true;
        imgGenBtn.textContent = t('生成中...', 'Generating...');
        state.imgTestResult = { loading: true, elapsedSec: 0 };
        updateImgResultSlot();
        if (state._imgGenTimer) clearInterval(state._imgGenTimer);
        state._imgGenTimer = setInterval(function () {
          elapsed += 1;
          if (state.imgTestResult && state.imgTestResult.loading) state.imgTestResult.elapsedSec = elapsed;
          var msgEl = document.getElementById('imgGenLoadingMsg');
          if (msgEl) msgEl.textContent = t('正在生成测试图片（' + elapsed + 's，通常需要 10-35 秒）...', 'Generating test image (' + elapsed + 's, typically 10-35s)...');
        }, 1000);
        try {
          var res = await api('/media-config/test-image', {
            method: 'POST',
            body: JSON.stringify({ connectionId: act.conn.id, prompt: prompt, config: imgPayload })
          });
          if (res && res.ok && res.imageBase64) {
            state.imgTestResult = { ok: true, src: 'data:' + (res.mimeType || 'image/png') + ';base64,' + res.imageBase64, model: res.model, bytes: res.bytes, latencyMs: res.latencyMs };
          } else {
            state.imgTestResult = { ok: false, error: (res && res.error) || t('生图失败', 'Image generation failed') };
          }
        } catch (err) {
          state.imgTestResult = { ok: false, error: (err && err.message) || t('生图失败', 'Image generation failed') };
        } finally {
          if (state._imgGenTimer) { clearInterval(state._imgGenTimer); state._imgGenTimer = null; }
          var btnNow = document.getElementById('imgGenTestBtn');
          if (btnNow) { btnNow.disabled = false; btnNow.textContent = t('生成测试图', 'Generate'); }
          updateImgResultSlot();
        }
      };
    }

    var wsRunBtn = document.getElementById('wsRunTestBtn');
    if (wsRunBtn) {
      wsRunBtn.onclick = async function () {
        if (wsRunBtn.disabled) return;
        syncActiveMediaEditorToState();
        var act = getActiveMediaConn('webSearch');
        var wsPayload = buildSingleConnPayload('webSearch', act.conn);
        var q = (document.getElementById('wsTestQuery') && document.getElementById('wsTestQuery').value.trim()) || state.wsTestQuery || t('今日 AI 科技新闻', 'today AI technology news');
        state.wsTestQuery = q;
        wsRunBtn.disabled = true;
        wsRunBtn.textContent = t('搜索中...', 'Searching...');
        state.wsTestResult = { loading: true };
        updateWsResultSlot();
        try {
          var res = await api('/media-config/test-web-search', {
            method: 'POST',
            body: JSON.stringify({ connectionId: act.conn.id, query: q, config: wsPayload })
          });
          state.wsTestResult = res;
        } catch (err) {
          state.wsTestResult = { ok: false, error: (err && err.message) || t('搜索失败', 'Search failed') };
        } finally {
          var btnNow = document.getElementById('wsRunTestBtn');
          if (btnNow) { btnNow.disabled = false; btnNow.textContent = t('测试搜索', 'Search'); }
          updateWsResultSlot();
        }
      };
    }

    var saveMedia = document.getElementById('saveMediaBtn');
    if (saveMedia) saveMedia.onclick = async function () {
      var payload = collectMediaPayloadFromDom();
      try {
        var resp = await api('/media-config', { method: 'PUT', body: JSON.stringify(payload) });
        state.mediaConfig = (resp && resp.config && typeof resp.config === 'object') ? resp.config : (resp || payload);
        state.mediaPendingApiKeys = {};
        state.mediaDirty = false;
        toast(t('语音与媒体配置已保存', 'Media settings saved'), 'success');
        render();
      } catch (e) {
        try {
          await api('/tenant-settings', { method: 'PUT', body: JSON.stringify({ mediaConfig: payload }) });
          toast(t('配置已保存', 'Saved'), 'success');
        } catch (err2) {
          toast(err2.message || e.message, 'danger');
        }
      }
    };

    var testBtns = document.querySelectorAll('[data-test-media]');
    for (var i = 0; i < testBtns.length; i++) {
      testBtns[i].onclick = async function () {
        var kind = this.getAttribute('data-test-media');
        var connId = this.getAttribute('data-test-conn-id') || '';
        var btn = this;
        syncActiveMediaEditorToState();
        var act = getActiveMediaConn(kind);
        var connPayload = buildSingleConnPayload(kind, act.conn);
        state.mediaTestResults = state.mediaTestResults || {};
        state.mediaTestResults[kind] = { testing: true };
        var resEl = document.getElementById('mediaTestRes_' + kind);
        if (resEl) { resEl.className = 'inline-test-result badge'; resEl.textContent = t('测试中...', 'Testing...'); }
        btn.disabled = true;
        try {
          var res = await api('/media-config/test', {
            method: 'POST',
            body: JSON.stringify({ kind: kind, service: kind, connectionId: connId || act.conn.id, config: connPayload })
          });
          var ok = Boolean(res && res.ok !== false);
          state.mediaTestResults[kind] = { ok: ok, latencyMs: res && res.latencyMs, error: res && (res.error || res.message) };
          state.mediaConnTestResults = state.mediaConnTestResults || {};
          state.mediaConnTestResults[kind + ':' + (connId || act.conn.id)] = state.mediaTestResults[kind];
        } catch (err) {
          state.mediaTestResults[kind] = { ok: false, error: (err && err.message) || 'Error' };
        } finally {
          btn.disabled = false;
          var r2 = state.mediaTestResults[kind];
          var el2 = document.getElementById('mediaTestRes_' + kind);
          if (el2) {
            if (r2.ok) {
              el2.className = 'inline-test-result badge badge-success';
              el2.textContent = t('连通正常', 'OK') + (r2.latencyMs != null ? (' · ' + r2.latencyMs + 'ms') : '');
            } else {
              el2.className = 'inline-test-result badge badge-danger';
              el2.textContent = t('失败: ', 'Failed: ') + String(r2.error || 'Error').slice(0, 48);
              el2.title = String(r2.error || '');
            }
          }
        }
      };
    }
  }

`;
