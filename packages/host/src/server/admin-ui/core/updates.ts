export const ADMIN_UI_CORE_UPDATES_JS = `
  function _updShortDigest(d) {
    if (!d) return '-';
    var s = String(d);
    if (s.indexOf('sha256:') === 0) return s.slice(0, 19) + '…';
    return s.length > 18 ? s.slice(0, 18) + '…' : s;
  }

  function _updFmtBytes(b) {
    var n = Number(b || 0);
    if (!Number.isFinite(n) || n <= 0) return '';
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1048576).toFixed(2) + ' MB';
  }

  function pickLocalizedNotes(obj) {
    if (!obj || typeof obj !== 'object') return '';
    var code = normalizeLang(state.lang || 'en').toLowerCase();
    var primary = code.split('-')[0] || '';
    var byLocale = obj.releaseNotesByLocale;
    if (byLocale && typeof byLocale === 'object' && !Array.isArray(byLocale)) {
      var keys = Object.keys(byLocale);
      for (var i = 0; i < keys.length; i++) {
        var norm = String(keys[i]).trim().replace(/_/g, '-').toLowerCase();
        if (norm === code && typeof byLocale[keys[i]] === 'string' && byLocale[keys[i]].trim()) {
          return byLocale[keys[i]].trim();
        }
      }
      for (var j = 0; j < keys.length; j++) {
        var normP = String(keys[j]).trim().replace(/_/g, '-').toLowerCase();
        if ((normP === primary || (primary === 'zh' && normP === 'zh-cn')) && typeof byLocale[keys[j]] === 'string' && byLocale[keys[j]].trim()) {
          return byLocale[keys[j]].trim();
        }
      }
    }
    var zh = typeof obj.releaseNotesZh === 'string' ? obj.releaseNotesZh.trim() : '';
    var en = typeof obj.releaseNotesEn === 'string' ? obj.releaseNotesEn.trim() : '';
    var base = typeof obj.releaseNotes === 'string' ? obj.releaseNotes.trim() : '';
    if (primary === 'zh') return zh || base || en || '';
    return en || base || zh || '';
  }

  function formatChangelogHtml(notes) {
    var raw = String(notes || '').trim();
    if (!raw) {
      return '<div style="color:var(--text-muted)">' + esc(t('暂未提供详细更新日志。', 'No detailed release notes provided.')) + '</div>';
    }
    var lines = raw.split(/\\r?\\n/);
    var out = [];
    var inList = false;
    var inlineFmt = function (s) {
      return esc(s).replace(/\\\`([^\\\`]+)\\\`/g, '<code>$1</code>').replace(/\\*\\*([^*]+)\\*\\*/g, '<strong>$1</strong>');
    };
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i].trim();
      if (!line) {
        if (inList) { out.push('</ul>'); inList = false; }
        continue;
      }
      if (/^#{1,4}\\s+/.test(line)) {
        if (inList) { out.push('</ul>'); inList = false; }
        out.push('<h4>' + inlineFmt(line.replace(/^#{1,4}\\s+/, '')) + '</h4>');
      } else if (/^[-*•]\\s+/.test(line)) {
        if (!inList) { out.push('<ul>'); inList = true; }
        out.push('<li>' + inlineFmt(line.replace(/^[-*•]\\s+/, '')) + '</li>');
      } else {
        if (inList) { out.push('</ul>'); inList = false; }
        out.push('<p style="margin:4px 0">' + inlineFmt(line) + '</p>');
      }
    }
    if (inList) out.push('</ul>');
    return out.join('');
  }

  function getUpdateBadgeInfo() {
    var ov = state.updatesOverview;
    if (!ov) return null;
    var hUp = Boolean(ov.host && ov.host.updateAvailable);
    var bUp = Boolean(ov.box && ov.box.updateAvailable);
    var wUp = Boolean(ov.web && ov.web.updateAvailable);
    if (!hUp && !bUp && !wUp) return null;
    var label = '';
    if (hUp && bUp) label = t('Host 与 Box 有新版本', 'Host & Box updates');
    else if (hUp) label = t('可升级 v' + (ov.host.latestVersion || ''), 'Update v' + (ov.host.latestVersion || ''));
    else if (bUp) label = t('Box 镜像可更新', 'Box image update');
    else label = t('Web 可升级 v' + (ov.web.latestVersion || ''), 'Web v' + (ov.web.latestVersion || ''));
    return { label: label, host: hUp, box: bUp, web: wUp };
  }

  function syncTopLeftUpdateBadgeDom() {
    var info = getUpdateBadgeInfo();
    var sbWrap = document.getElementById('topLeftUpdateWrap');
    if (sbWrap) {
      sbWrap.innerHTML = info
        ? '<button type="button" class="sb-update-pill" id="topLeftUpdateBtn"><span class="sb-update-dot"></span><span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(info.label) + '</span></button>'
        : '';
      var sbBtn = document.getElementById('topLeftUpdateBtn');
      if (sbBtn) sbBtn.onclick = function () { openSystemUpdateModal(); };
    }
    var mWrap = document.getElementById('mobileTopUpdateWrap');
    if (mWrap) {
      mWrap.innerHTML = info
        ? '<button type="button" class="mobile-update-btn" id="mobileTopUpdateBtn"><span class="sb-update-dot"></span><span>' + esc(t('更新', 'Update')) + '</span></button>'
        : '';
      var mBtn = document.getElementById('mobileTopUpdateBtn');
      if (mBtn) mBtn.onclick = function () { openSystemUpdateModal(); };
    }
  }

  async function loadSystemUpdatesOverview(refresh) {
    if (!state.authenticated) return null;
    try {
      var res = await api('/updates/overview' + (refresh ? '?refresh=1' : ''));
      state.updatesOverview = res;
      if (res && res.bootId && state.status) {
        state.status.bootId = res.bootId;
      }
      syncTopLeftUpdateBadgeDom();
      return res;
    } catch (e) {
      return state.updatesOverview;
    }
  }

  function _renderUpdSteps(activeIdx, failedMsg) {
    var labels = [
      t('下载云端安装包并校验 SHA-256', 'Download package & verify SHA-256'),
      t('原子替换运行文件（数据卷零影响）', 'Atomically replace runtime files (data intact)'),
      t('无感重启 Host 服务进程…', 'Restarting Host service seamlessly…'),
      t('等待新版本就绪并自动恢复控制台', 'Waiting for new version & reconnecting console')
    ];
    return '<div class="upd-steps-list">' + labels.map(function (lb, idx) {
      var cls = 'upd-step-row';
      if (idx < activeIdx) cls += ' is-done';
      else if (idx === activeIdx && !failedMsg) cls += ' is-active';
      return '<div class="' + cls + '"><span class="upd-step-dot"></span><span>' + esc(lb) + '</span></div>';
    }).join('') + '</div>' +
      (failedMsg ? '<div style="margin-top:10px;padding:10px 12px;border-radius:10px;background:var(--danger-bg);color:var(--danger);font-size:12.5px">' + esc(failedMsg) + '</div>' : '');
  }

  async function runHostSeamlessUpdate(targetVersion) {
    var oldBootId = (state.status && state.status.bootId) || (state.updatesOverview && state.updatesOverview.bootId) || '';
    var renderProgress = function (stepIdx, msg, doneVer) {
      var bodyHtml =
        '<div style="font-size:13px;color:var(--text-secondary)">' +
        esc(doneVer ? t('Host 已无感升级至 v' + doneVer + '，即将自动刷新页面…', 'Host updated to v' + doneVer + ', reloading…') : t('升级过程中您的数据、会话与配置均完整保留，完成后将自动恢复连接。', 'Your data, chats & config stay intact. The console reconnects automatically.')) +
        '</div>' + _renderUpdSteps(stepIdx, msg);
      openModal(t('正在升级 RokBot Host v' + (targetVersion || ''), 'Updating RokBot Host v' + (targetVersion || '')), bodyHtml, null, { wide: false });
    };
    renderProgress(0, '', '');
    var applyRes = null;
    try {
      applyRes = await api('/updates/apply-host', {
        method: 'POST',
        body: JSON.stringify({ refresh: true })
      });
    } catch (e) {
      var em = (e && e.message) || String(e);
      if (/failed to fetch|network|reset|eof/i.test(em)) {
        applyRes = { ok: true, restarting: true, version: targetVersion };
      } else {
        renderProgress(0, em, '');
        return;
      }
    }
    var resolvedVer = (applyRes && applyRes.version) || targetVersion || '';
    renderProgress(2, '', '');
    await new Promise(function (r) { setTimeout(r, 600); });
    renderProgress(3, '', '');
    var startedAt = Date.now();
    var sawDrop = false;
    var deadline = startedAt + 90000;
    while (Date.now() < deadline) {
      await new Promise(function (r) { setTimeout(r, 1000); });
      try {
        var hr = await fetch('/health', { cache: 'no-store' });
        if (!hr.ok) { sawDrop = true; continue; }
        var hj = await hr.json().catch(function () { return {}; });
        var newBootId = hj && hj.bootId ? String(hj.bootId) : '';
        var bootChanged = Boolean(oldBootId && newBootId && newBootId !== oldBootId);
        var verMatched = Boolean(resolvedVer && hj && hj.version === resolvedVer && (sawDrop || Date.now() - startedAt > 3500));
        if (bootChanged || verMatched || (applyRes && applyRes.restarting === false)) {
          renderProgress(4, '', resolvedVer || (hj && hj.version) || '');
          toast(t('Host 已无感升级至 v' + (resolvedVer || (hj && hj.version) || ''), 'Host updated to v' + (resolvedVer || (hj && hj.version) || '')), 'success');
          setTimeout(function () { window.location.reload(); }, 900);
          return;
        }
      } catch (pollErr) {
        sawDrop = true;
      }
    }
    renderProgress(3, t('等待重启超时，请手动刷新页面检查服务状态。', 'Timed out waiting for restart. Please refresh the page.'), '');
  }

  async function runBoxImageUpdate(imageOverride) {
    var renderBoxResult = function (ok, titleText, detailText, resObj) {
      var toneBg = ok ? 'var(--success-bg)' : 'var(--danger-bg)';
      var toneColor = ok ? 'var(--success)' : 'var(--danger)';
      var metaParts = [];
      if (resObj && resObj.containerName) metaParts.push(t('容器：', 'Container: ') + resObj.containerName);
      if (resObj && resObj.targetImage) metaParts.push(t('镜像：', 'Image: ') + resObj.targetImage);
      if (resObj && resObj.newDigest) metaParts.push('Digest: ' + _updShortDigest(resObj.newDigest));
      var metaHtml = metaParts.length
        ? '<div class="mono" style="margin-top:8px;font-size:11.5px;color:var(--text-secondary);line-height:1.6">' +
          metaParts.map(function (line) { return '<div>' + esc(line) + '</div>'; }).join('') +
          '</div>'
        : '';
      var bodyHtml =
        '<div style="padding:11px 13px;border-radius:11px;background:' + toneBg + ';color:' + toneColor + ';font-size:13px;font-weight:500;line-height:1.5">' +
        esc(detailText) +
        '</div>' +
        metaHtml +
        '<div class="row" style="justify-content:flex-end;margin-top:14px;gap:8px">' +
        '<button type="button" class="btn btn-secondary btn-sm" id="boxUpdResultBackBtn">' + esc(t('返回更新面板', 'Back to Updates')) + '</button>' +
        '<button type="button" class="btn btn-sm" id="boxUpdResultDoneBtn">' + esc(ok ? t('完成', 'Done') : t('关闭', 'Close')) + '</button>' +
        '</div>';
      openModal(titleText, bodyHtml, function (closeModal) {
        var backBtn = document.getElementById('boxUpdResultBackBtn');
        if (backBtn) backBtn.onclick = function () { void openSystemUpdateModal(false); };
        var doneBtn = document.getElementById('boxUpdResultDoneBtn');
        if (doneBtn) doneBtn.onclick = closeModal;
      }, { wide: false });
    };

    openModal(
      t('正在更新 Box 云电脑镜像', 'Updating Box Image'),
      '<div style="font-size:13px;color:var(--text-secondary)">' + esc(t('正在拉取最新镜像并保留全部工作区卷（/workspace、/home/box、/data）进行无感重建；若健康检查失败将自动回滚至旧版容器。', 'Pulling latest image and recreating Box with all volumes preserved and automatic rollback on failure.')) + '</div>' +
      '<div class="upd-steps-list"><div class="upd-step-row is-active"><span class="upd-step-dot"></span><span>' + esc(t('拉取镜像并重建容器中，请勿关闭窗口…', 'Pulling image & recreating container…')) + '</span></div></div>',
      null,
      { wide: false }
    );
    try {
      var res = await api('/updates/apply-box', {
        method: 'POST',
        body: JSON.stringify({ image: imageOverride || undefined })
      });
      await loadSystemUpdatesOverview(true);
      var sameImage = Boolean(res && res.previousImageId && res.newImageId && res.previousImageId === res.newImageId);
      var successMsg = sameImage
        ? t('Box 容器已重建完成，本地已是上游最新镜像（未发现新的镜像层）。', 'Box container recreated; image already matches the latest upstream build.')
        : t('Box 云电脑镜像更新成功，新容器已通过健康检查。', 'Box image updated successfully and passed health checks.');
      renderBoxResult(true, t('Box 更新完成', 'Box Update Complete'), successMsg, res);
      toast(t('Box 镜像更新完成', 'Box image updated') + (res && res.newDigest ? (' · ' + _updShortDigest(res.newDigest)) : ''), 'success');
    } catch (e) {
      var errMsg = (e && e.message) || t('Box 更新失败', 'Box update failed');
      await loadSystemUpdatesOverview(false);
      renderBoxResult(false, t('Box 更新失败', 'Box Update Failed'), errMsg, null);
      toast(errMsg, 'danger');
    }
  }

  async function openSystemUpdateModal(forceRefresh) {
    if (!state.updatesOverview || forceRefresh) {
      await loadSystemUpdatesOverview(Boolean(forceRefresh));
    }
    var ov = state.updatesOverview || {};
    var host = ov.host || {};
    var box = ov.box || null;
    var web = ov.web || {};
    var hUp = Boolean(host.updateAvailable);
    var bUp = Boolean(box && box.updateAvailable);
    var wUp = Boolean(web.updateAvailable);

    var hostCard =
      '<div class="upd-section-card">' +
      '<div class="row" style="justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">' +
      '<div>' +
      '<div class="row" style="gap:8px;align-items:center">' +
      '<strong style="font-size:14.5px">' + esc(t('Host 服务端', 'Host Server')) + '</strong>' +
      (hUp ? '<span class="badge badge-info">' + esc(t('发现新版本', 'Update available')) + '</span>' : '<span class="badge badge-success">' + esc(t('已是最新', 'Up to date')) + '</span>') +
      '</div>' +
      '<div style="font-size:12px;color:var(--text-secondary);margin-top:3px" class="mono">v' + esc(host.currentVersion || '-') +
      (host.latestVersion ? (' → v' + esc(host.latestVersion)) : '') +
      (host.size ? (' · ' + esc(_updFmtBytes(host.size))) : '') +
      (host.publishedAt ? (' · ' + esc(String(host.publishedAt).slice(0, 10))) : '') +
      '</div>' +
      '</div>' +
      '<div class="row" style="gap:6px">' +
      (hUp ? '<button type="button" class="btn btn-sm" id="updModalApplyHostBtn">' + esc(t('立即更新并无感重启', 'Update & Restart')) + '</button>' : '') +
      '</div>' +
      '</div>' +
      '<div class="upd-changelog-box">' + formatChangelogHtml(pickLocalizedNotes(host)) + '</div>' +
      (host.sha256 ? '<div class="mono" style="margin-top:6px;font-size:11px;color:var(--text-muted)">SHA-256: ' + esc(String(host.sha256).slice(0, 24)) + '…</div>' : '') +
      '</div>';

    var boxReasonText = '';
    if (box && box.updateReason === 'upstream_image_digest_changed') boxReasonText = t('上游镜像 Digest 已变更', 'Upstream image digest changed');
    else if (box && box.updateReason === 'local_image_rebuilt') boxReasonText = t('检测到本地镜像已重建', 'Local image tag rebuilt');
    else if (box && box.updateReason === 'cloud_manifest_update') boxReasonText = t('云端发布新版 Box 镜像', 'Cloud Box manifest updated');

    var boxBadgeHtml = bUp
      ? '<span class="badge badge-info">' + esc(boxReasonText || t('可更新', 'Update available')) + '</span>'
      : (box && box.digestCheckUnavailable
        ? '<span class="badge">' + esc(t('本地 Digest 未校验', 'Local digest unverified')) + '</span>'
        : '<span class="badge badge-success">' + esc(t('已是最新', 'Up to date')) + '</span>');

    var boxContainerLabel = box
      ? (box.containerName ||
          (box.dockerSocketAvailable
            ? t('未找到容器', 'No container')
            : (box.boxReachable ? t('Box 在线', 'Box online') : t('未挂载 Docker Socket', 'No Docker socket'))))
      : '';

    var curBoxVer = box && box.currentImageVersion
      ? String(box.currentImageVersion).replace(/^v/i, '').trim()
      : '';
    var latestBoxVer = box && box.latestVersion
      ? String(box.latestVersion).replace(/^v/i, '').trim()
      : '';
    var boxVersionSuffix = curBoxVer
      ? (' · v' + esc(curBoxVer) + (bUp && latestBoxVer && latestBoxVer !== curBoxVer ? (' → v' + esc(latestBoxVer)) : ''))
      : (bUp && latestBoxVer ? (' · → v' + esc(latestBoxVer)) : '');

    var boxDigestLine = '';
    if (box) {
      if (box.currentDigest && box.remoteDigest) {
        if (box.currentDigest === box.remoteDigest) {
          boxDigestLine = t('镜像 Digest 一致：', 'Image digest matches upstream: ') + _updShortDigest(box.currentDigest);
        } else {
          boxDigestLine =
            t('本地 ', 'Local ') + _updShortDigest(box.currentDigest) +
            ' → ' +
            t('上游 ', 'Upstream ') + _updShortDigest(box.remoteDigest);
        }
      } else if (box.remoteDigest) {
        boxDigestLine = t('上游 ', 'Upstream ') + _updShortDigest(box.remoteDigest);
      } else if (box.currentDigest) {
        boxDigestLine = t('本地 ', 'Local ') + _updShortDigest(box.currentDigest);
      }
    }

    var boxCard = box
      ? '<div class="upd-section-card">' +
        '<div class="row" style="justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">' +
        '<div>' +
        '<div class="row" style="gap:8px;align-items:center">' +
        '<strong style="font-size:14.5px">' + esc(t('Box 云电脑镜像', 'Box Runtime Image')) + '</strong>' +
        boxBadgeHtml +
        '</div>' +
        '<div class="mono" style="font-size:11.5px;color:var(--text-secondary);margin-top:3px">' +
        esc(boxContainerLabel) +
        boxVersionSuffix +
        ' · ' + esc(box.currentImage || box.configuredImage || '-') +
        '</div>' +
        (boxDigestLine
          ? '<div class="mono" style="font-size:11px;color:var(--text-muted);margin-top:2px">' + esc(boxDigestLine) + '</div>'
          : '') +
        '</div>' +
        '<div class="row" style="gap:6px">' +
        '<button type="button" class="btn btn-secondary btn-xs" id="updModalCheckBoxBtn">' + esc(t('检查镜像', 'Check Image')) + '</button>' +
        (box.canAutoApply && bUp ? '<button type="button" class="btn btn-sm" id="updModalApplyBoxBtn">' + esc(t('一键更新 Box', 'Update Box')) + '</button>' : '') +
        '</div>' +
        '</div>' +
        '<div class="row" style="gap:6px;margin-top:9px;flex-wrap:nowrap">' +
        '<input class="input mono" id="updModalBoxImageInput" style="font-size:11.5px;padding:6px 10px;flex:1" value="' + esc(box.configuredImage || '') + '" placeholder="ghcr.io/owner/rokbot-box:latest" />' +
        '<button type="button" class="btn btn-secondary btn-xs" id="updModalSaveBoxImgBtn">' + esc(t('保存镜像源', 'Save Ref')) + '</button>' +
        '</div>' +
        (pickLocalizedNotes(box) ? '<div class="upd-changelog-box">' + formatChangelogHtml(pickLocalizedNotes(box)) + '</div>' : '') +
        (!box.canAutoApply && box.unavailableReason
          ? '<div style="margin-top:8px;padding:9px 11px;border-radius:10px;background:var(--warning-bg);color:var(--warning);font-size:12px">' +
            esc(box.unavailableReason) +
            '<div class="mono" style="margin-top:5px;padding:6px 8px;border-radius:7px;background:var(--bg-card);color:var(--text-primary);font-size:11px;word-break:break-all">' + esc(box.manualCommand || '') + '</div>' +
            '</div>'
          : '') +
        '</div>'
      : '';

    var webCard = wUp
      ? '<div class="upd-section-card">' +
        '<div class="row" style="justify-content:space-between;align-items:center;gap:8px">' +
        '<div><strong>' + esc(t('Web 工作区 (/web/)', 'Web Workspace (/web/)')) + '</strong><div class="mono" style="font-size:12px;color:var(--text-secondary)">v' + esc(web.currentVersion || '-') + ' → v' + esc(web.latestVersion || '-') + '</div></div>' +
        '<button type="button" class="btn btn-secondary btn-sm" id="updModalApplyWebBtn">' + esc(t('更新 Web', 'Update Web')) + '</button>' +
        '</div>' +
        (pickLocalizedNotes(web) ? '<div class="upd-changelog-box">' + formatChangelogHtml(pickLocalizedNotes(web)) + '</div>' : '') +
        '</div>'
      : '';

    var footerHtml =
      '<div class="row" style="justify-content:space-between;margin-top:14px;gap:8px">' +
      '<button type="button" class="btn btn-secondary btn-sm" id="updModalRefreshAllBtn">' + esc(t('重新检查全部更新', 'Re-check All')) + '</button>' +
      '<button type="button" class="btn btn-ghost btn-sm" id="updModalCloseBtn">' + esc(t('关闭', 'Close')) + '</button>' +
      '</div>';

    openModal(t('系统更新与更新日志', 'System Updates & Changelog'), hostCard + boxCard + webCard + footerHtml, function (closeModal) {
      var closeBtn = document.getElementById('updModalCloseBtn');
      if (closeBtn) closeBtn.onclick = closeModal;
      var refAllBtn = document.getElementById('updModalRefreshAllBtn');
      if (refAllBtn) refAllBtn.onclick = async function () {
        refAllBtn.disabled = true;
        await loadSystemUpdatesOverview(true);
        openSystemUpdateModal(false);
      };
      var applyHostBtn = document.getElementById('updModalApplyHostBtn');
      if (applyHostBtn) applyHostBtn.onclick = function () {
        void runHostSeamlessUpdate(host.latestVersion || '');
      };
      var applyWebBtn = document.getElementById('updModalApplyWebBtn');
      if (applyWebBtn) applyWebBtn.onclick = async function () {
        applyWebBtn.disabled = true;
        try {
          await api('/updates/apply-web', { method: 'POST', body: JSON.stringify({ refresh: true }) });
          toast(t('Web 工作区已更新', 'Web workspace updated'), 'success');
          await loadSystemUpdatesOverview(false);
          openSystemUpdateModal(false);
        } catch (e) { toast(e.message, 'danger'); applyWebBtn.disabled = false; }
      };
      var saveBoxImgBtn = document.getElementById('updModalSaveBoxImgBtn');
      if (saveBoxImgBtn) saveBoxImgBtn.onclick = async function () {
        var inp = document.getElementById('updModalBoxImageInput');
        saveBoxImgBtn.disabled = true;
        try {
          await api('/updates/box/config', { method: 'PUT', body: JSON.stringify({ upstreamImage: inp ? inp.value.trim() : '' }) });
          toast(t('Box 镜像源已保存并完成检查', 'Box image source saved & checked'), 'success');
          await loadSystemUpdatesOverview(false);
          openSystemUpdateModal(false);
        } catch (e) { toast(e.message, 'danger'); saveBoxImgBtn.disabled = false; }
      };
      var chkBoxBtn = document.getElementById('updModalCheckBoxBtn');
      if (chkBoxBtn) chkBoxBtn.onclick = async function () {
        var inp = document.getElementById('updModalBoxImageInput');
        chkBoxBtn.disabled = true;
        try {
          await api('/updates/box/check', { method: 'POST', body: JSON.stringify({ image: inp ? inp.value.trim() : undefined }) });
          await loadSystemUpdatesOverview(false);
          openSystemUpdateModal(false);
        } catch (e) { toast(e.message, 'danger'); chkBoxBtn.disabled = false; }
      };
      var applyBoxBtn = document.getElementById('updModalApplyBoxBtn');
      if (applyBoxBtn) applyBoxBtn.onclick = function () {
        var inp = document.getElementById('updModalBoxImageInput');
        void runBoxImageUpdate(inp ? inp.value.trim() : '');
      };
    }, { wide: true });
  }
`;
