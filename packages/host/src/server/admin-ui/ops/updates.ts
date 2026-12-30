export const ADMIN_UI_OPS_UPDATES_JS = `
  /* ========================== 3. UPDATES PAGE ========================== */
  async function loadUpdates() {
    opsEnsureState();
    try {
      var res = await Promise.all([
        api('/updates/config'),
        api('/updates/overview').catch(function () { return null; })
      ]);
      state.updatesData = res[0];
      if (res[1]) {
        state.updatesOverview = res[1];
        if (typeof syncTopLeftUpdateBadgeDom === 'function') syncTopLeftUpdateBadgeDom();
      }
    } catch (e) {
      state.updatesData = { unavailable: true, error: e.message || 'updates service unavailable' };
    }
  }

  function renderUpdatesPage() {
    opsEnsureState();
    var data = state.updatesData || {};
    if (data.unavailable) {
      return (
        '<section data-page="updates">' +
        '<div class="page-header"><div><h1 class="page-title">' + t('版本与更新', 'Updates & Releases') + '</h1><p class="page-sub">' + t('管理 Host 更新源、自动同步与各平台客户端更新推送', 'Manage update feeds, auto-sync & client update notifications') + '</p></div></div>' +
        '<div class="card"><div class="row" style="gap:10px">' + opsSvgIcon('warn', 'var(--warning)', 18) + '<div><div style="font-weight:600">' + t('更新服务当前不可用', 'Updates service unavailable') + '</div><div style="font-size:12.5px;color:var(--text-secondary)">' + esc(data.error || '') + '</div></div></div></div>' +
        '</section>'
      );
    }

    var cfg = data.config || {};
    var st = data.status || {};
    var plats = st.platforms || {};
    var desktopMac = plats.mac || {};
    var desktopWin = plats.win || {};
    var desktopVer = desktopMac.versionName || desktopWin.versionName || '-';
    var desktopSub = 'macOS: ' + (desktopMac.versionName || '-') + ' · Windows: ' + (desktopWin.versionName || '-');
    var desktopErr = desktopMac.lastError || desktopWin.lastError || '';
    var desktopTime = desktopMac.fetchedAt || desktopWin.fetchedAt || desktopMac.publishedAt || '';

    var android = plats.android || {};
    var web = plats.web || {};

    var platformRows = [
      {
        key: 'desktop',
        name: t('桌面端 (macOS / Windows)', 'Desktop (macOS / Windows)'),
        version: desktopVer,
        meta: desktopSub + (desktopTime ? (' · ' + desktopTime.slice(0, 19).replace('T', ' ')) : ''),
        err: desktopErr,
        pushed: desktopMac.lastPushedVersion || desktopWin.lastPushedVersion || ''
      },
      {
        key: 'android',
        name: t('Android 客户端', 'Android Client'),
        version: android.versionName || '-',
        meta: (android.versionCode ? ('code ' + android.versionCode) : t('暂无清单', 'No manifest yet')) +
          (android.size ? (' · ' + opsFmtBytes(android.size)) : '') +
          (android.deltaCount ? (' · ' + android.deltaCount + ' delta') : '') +
          (android.fetchedAt ? (' · ' + android.fetchedAt.slice(0, 19).replace('T', ' ')) : ''),
        err: android.lastError || '',
        pushed: android.lastPushedVersion || ''
      },
      {
        key: 'web',
        name: t('Web 工作区 (/web/)', 'Web Workspace (/web/)'),
        version: web.versionName || '-',
        meta: (web.publishedAt ? (t('发布: ', 'Published: ') + web.publishedAt.slice(0, 19).replace('T', ' ')) : '') +
          (web.fetchedAt ? ((web.publishedAt ? ' · ' : '') + t('检查: ', 'Checked: ') + web.fetchedAt.slice(0, 19).replace('T', ' ')) : t('等待首次同步', 'Pending first sync')),
        err: web.lastError || '',
        pushed: web.lastPushedVersion || ''
      }
    ];

    var rowsHtml = platformRows.map(function (p) {
      var statusBadge = p.err
        ? '<span class="badge badge-danger">' + t('同步失败', 'Error') + '</span>'
        : (p.version !== '-' ? '<span class="badge badge-success">' + t('已同步', 'Synced') + '</span>' : '<span class="badge">' + t('未知', 'Pending') + '</span>');
      return (
        '<div class="list-row">' +
        '<div style="min-width:0;flex:1">' +
        '<div class="row" style="gap:8px;align-items:center">' +
        '<strong style="font-size:14px">' + esc(p.name) + '</strong>' +
        statusBadge +
        (p.pushed ? '<span class="badge badge-info">' + t('已推送 ', 'Pushed ') + esc(p.pushed) + '</span>' : '') +
        '</div>' +
        '<div style="font-size:12px;color:var(--text-secondary);margin-top:3px">' + esc(p.err || p.meta) + '</div>' +
        '</div>' +
        '<div class="mono" style="font-size:15px;font-weight:700;flex-shrink:0">' + esc(p.version) + '</div>' +
        '</div>'
      );
    }).join('');

    var ovAll = state.updatesOverview || {};
    var hostOv = ovAll.host || {};
    var boxOv = ovAll.box || {};
    var heroCardsHtml =
      '<div class="upd-hero-grid">' +
      '<div class="card" style="padding:16px">' +
      '<div class="row" style="justify-content:space-between;align-items:center;gap:8px;margin-bottom:6px">' +
      '<div class="row" style="gap:8px;align-items:center"><strong style="font-size:14.5px">' + t('Host 服务端', 'Host Server') + '</strong>' +
      (hostOv.updateAvailable ? '<span class="badge badge-info">' + t('可升级', 'Update') + '</span>' : '<span class="badge badge-success">' + t('已是最新', 'Latest') + '</span>') +
      '</div>' +
      '<span class="mono" style="font-weight:700">v' + esc(hostOv.currentVersion || ((state.status && state.status.hostVersion) || '').replace(/-native$/i, '') || '-') + '</span>' +
      '</div>' +
      '<div style="font-size:12px;color:var(--text-secondary);margin-bottom:10px">' +
      (hostOv.updateAvailable ? esc(t('云端最新 v' + (hostOv.latestVersion || '') + '，支持查看更新日志并无感自动重启', 'Cloud latest v' + (hostOv.latestVersion || '') + ' with changelog & seamless restart')) : esc(t('当前已是最新云端版本，点击可查看更新日志', 'Running latest cloud release. Click to inspect changelog.'))) +
      '</div>' +
      '<div class="row" style="gap:8px">' +
      '<button type="button" class="btn btn-sm' + (hostOv.updateAvailable ? '' : ' btn-secondary') + '" id="updPageHostModalBtn">' + (hostOv.updateAvailable ? t('查看日志并升级', 'Changelog & Upgrade') : t('查看更新日志', 'View Changelog')) + '</button>' +
      '</div>' +
      '</div>' +
      '<div class="card" style="padding:16px">' +
      '<div class="row" style="justify-content:space-between;align-items:center;gap:8px;margin-bottom:6px">' +
      '<div class="row" style="gap:8px;align-items:center"><strong style="font-size:14.5px">' + t('Box 云电脑镜像', 'Box Runtime Image') + '</strong>' +
      (boxOv.updateAvailable
        ? '<span class="badge badge-info">' + t('可更新', 'Update') + '</span>'
        : (boxOv.digestCheckUnavailable
          ? '<span class="badge">' + t('未校验 Digest', 'Unverified') + '</span>'
          : '<span class="badge badge-success">' + t('已同步', 'Synced') + '</span>')) +
      '</div>' +
      '<span class="mono" style="font-size:12px;color:var(--text-secondary)">' + esc(boxOv.containerName || (boxOv.currentImageVersion ? ('v' + String(boxOv.currentImageVersion).replace(/^v/i, '')) : '-')) + '</span>' +
      '</div>' +
      '<div class="mono" style="font-size:11.5px;color:var(--text-secondary);margin-bottom:10px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' +
      esc(boxOv.currentImage || boxOv.configuredImage || t('点击检查上游镜像变更', 'Click to check upstream image')) +
      '</div>' +
      '<div class="row" style="gap:8px">' +
      '<button type="button" class="btn btn-secondary btn-sm" id="updPageBoxModalBtn">' + (boxOv.updateAvailable ? t('更新 Box 镜像', 'Update Box Image') : t('检查 Box 镜像', 'Check Box Image')) + '</button>' +
      '</div>' +
      '</div>' +
      '</div>';

    return (
      '<section data-page="updates">' +
      '<div class="page-header">' +
      '<div><h1 class="page-title">' + t('版本与更新', 'Updates & Releases') + '</h1><p class="page-sub">' + t('管理更新源地址、自动同步策略、各平台版本清单与客户端更新推送', 'Configure update feeds, auto-sync policy, platform versions & push broadcasts') + '</p></div>' +
      '<div class="row" style="gap:8px">' +
      '<button type="button" class="btn btn-secondary btn-sm" id="syncUpdatesBtn">' + t('立即同步', 'Sync Now') + '</button>' +
      '<button type="button" class="btn btn-sm" id="saveUpdatesConfigBtn">' + t('保存配置', 'Save Config') + '</button>' +
      '</div>' +
      '</div>' +
      heroCardsHtml +

      '<div class="card" style="margin-bottom:16px">' +
      '<div class="row" style="justify-content:space-between;align-items:center;margin-bottom:14px">' +
      '<div><div style="font-size:15px;font-weight:600">' + t('更新源与同步策略', 'Feed Source & Sync Policy') + '</div><div style="font-size:12.5px;color:var(--text-secondary)">' + t('上次同步：', 'Last synced: ') + esc(st.lastSyncedAt ? st.lastSyncedAt.slice(0, 19).replace('T', ' ') : '-') + '</div></div>' +
      '<div class="row" style="gap:8px">' +
      '<span style="font-size:12.5px;font-weight:600">' + t('启用自动同步', 'Auto-sync') + '</span>' +
      switchHtml('updAutoCheck', cfg.autoCheckEnabled !== false) +
      '</div>' +
      '</div>' +
      '<div class="grid-3">' +
      '<div class="field-group" style="grid-column:span 2"><label class="field-label">' + t('更新源 URL (Upstream Feed Base URL)', 'Update Feed URL') + '</label><input class="input mono" id="updUpstreamUrl" value="' + esc(cfg.upstreamBaseUrl || '') + '" placeholder="https://updates.rokbot.cosfoc.com" /></div>' +
      '<div class="field-group"><label class="field-label">' + t('发布通道 (Track)', 'Release Track') + '</label><select class="select" id="updTrack">' +
      '<option value="stable"' + ((cfg.track || 'stable') === 'stable' ? ' selected' : '') + '>stable</option>' +
      '<option value="beta"' + (cfg.track === 'beta' ? ' selected' : '') + '>beta</option>' +
      '</select></div>' +
      '</div>' +
      '<div class="row" style="justify-content:space-between;margin-top:4px">' +
      '<div class="row" style="gap:18px;flex-wrap:wrap">' +
      '<div class="row" style="gap:8px">' + switchHtml('updEnabled', cfg.enabled !== false) + '<span style="font-size:12.5px">' + t('启用更新服务', 'Updates enabled') + '</span></div>' +
      '<div class="row" style="gap:8px">' + switchHtml('updAutoPush', Boolean(cfg.autoPushEnabled)) + '<span style="font-size:12.5px">' + t('发现新版本自动推送', 'Auto-push notifications') + '</span></div>' +
      '<div class="row" style="gap:8px">' + switchHtml('updAllowProxy', cfg.allowProxyDownload !== false) + '<span style="font-size:12.5px">' + t('允许 Host 代理下载', 'Allow proxy download') + '</span></div>' +
      '</div>' +
      '<div class="row" style="gap:8px">' +
      '<span style="font-size:12px;color:var(--text-secondary)">' + t('检查间隔(分钟)', 'Interval (min)') + '</span>' +
      '<input class="input" id="updIntervalMin" type="number" min="5" max="1440" style="width:84px;padding:6px 10px" value="' + esc(String(cfg.autoCheckIntervalMinutes || 30)) + '" />' +
      '</div>' +
      '</div>' +
      '</div>' +

      '<div class="section-head"><span class="section-title">' + t('平台版本清单', 'Platform Versions') + '</span></div>' +
      '<div class="card-flush" style="margin-bottom:16px">' + rowsHtml + '</div>' +
      '<form class="card" id="harmonyReleaseForm">' +
      '<h2>HarmonyOS NEXT</h2><div class="grid-3">' +
      '<label>' + t('安装包', 'Package') + '<input class="input" type="file" name="file" accept=".hap,.app" required /></label>' +
      '<label>Version name<input class="input" name="versionName" maxlength="64" required /></label>' +
      '<label>Version code<input class="input" type="number" min="1" name="versionCode" required /></label>' +
      '<label>Bundle name<input class="input" name="bundleName" value="dev.rokbot.local" required /></label>' +
      '<label>' + t('发布通道', 'Release track') + '<select class="select" name="track"><option>stable</option><option>nightly</option><option>dogfood</option></select></label>' +
      '<label>AppGallery URL<input class="input" name="appGalleryUrl" /></label>' +
      '<label>' + t('企业安装链接', 'Enterprise install URL') + '<input class="input" name="enterpriseInstallUrl" /></label>' +
      '<label>' + t('发布说明', 'Release notes') + '<textarea class="textarea" name="releaseNotes" maxlength="2048"></textarea></label></div>' +
      '<div class="row"><button type="submit" class="btn btn-secondary btn-sm">' + t('上传并发布', 'Upload and publish') +
      '</button><span id="harmonyReleaseStatus" aria-live="polite"></span></div></form>' +

      '<div class="card">' +
      '<div class="row" style="justify-content:space-between;align-items:center">' +
      '<div><div style="font-size:15px;font-weight:600">' + t('广播更新通知', 'Broadcast Update Notification') + '</div><div style="font-size:12.5px;color:var(--text-secondary)">' + t('向已登录的对应平台客户端发送版本升级提示。', 'Notify connected clients that a new version is available.') + '</div></div>' +
      '<div class="row" style="gap:8px">' +
      '<select class="select" id="updNotifyPlatform" style="width:140px">' +
      '<option value="all">' + t('全部平台 (all)', 'All platforms') + '</option>' +
      '<option value="mac">macOS</option>' +
      '<option value="win">Windows</option>' +
      '<option value="android">Android</option>' +
      '<option value="web">Web</option>' +
      '</select>' +
      '<button type="button" class="btn btn-secondary btn-sm" id="notifyUpdatesBtn">' + t('推送更新通知', 'Push Update Notification') + '</button>' +
      '</div>' +
      '</div>' +
      '</div>' +
      '</section>'
    );
  }

  function bindUpdatesEvents() {
    var harmonyForm = document.getElementById('harmonyReleaseForm');
    if (harmonyForm) {
      var harmonyStatus = document.getElementById('harmonyReleaseStatus');
      var harmonySubmit = harmonyForm.querySelector('button');
      api('/harmony/releases').then(function (result) {
        harmonyStatus.textContent = Object.keys(result.releases).map(function (track) {
          return track + ': ' + result.releases[track].versionName;
        }).join(' · ');
      }).catch(function (e) { harmonyStatus.textContent = e.message; });
      harmonyForm.onsubmit = async function (e) {
        e.preventDefault();
        var data = new FormData(harmonyForm);
        var file = data.get('file');
        if (!(file instanceof File) || !file.size) return;
        data.delete('file');
        var params = new URLSearchParams(data);
        params.set('filename', file.name);
        harmonySubmit.disabled = true;
        try {
          var result = await api('/harmony/releases?' + params, { method: 'POST', body: file,
            headers: { 'Content-Type': 'application/octet-stream' } });
          harmonyStatus.textContent = params.get('track') + ': ' + result.release.versionName;
        } catch (err) { harmonyStatus.textContent = err.message; }
        finally { harmonySubmit.disabled = false; }
      };
    }
    var hostModalBtn = document.getElementById('updPageHostModalBtn');
    if (hostModalBtn) hostModalBtn.onclick = function () { void openSystemUpdateModal(false); };
    var boxModalBtn = document.getElementById('updPageBoxModalBtn');
    if (boxModalBtn) boxModalBtn.onclick = function () { void openSystemUpdateModal(true); };
    var saveBtn = document.getElementById('saveUpdatesConfigBtn');
    if (saveBtn) saveBtn.onclick = async function () {
      var payload = {
        enabled: Boolean(document.getElementById('updEnabled') && document.getElementById('updEnabled').checked),
        autoCheckEnabled: Boolean(document.getElementById('updAutoCheck') && document.getElementById('updAutoCheck').checked),
        autoPushEnabled: Boolean(document.getElementById('updAutoPush') && document.getElementById('updAutoPush').checked),
        allowProxyDownload: Boolean(document.getElementById('updAllowProxy') && document.getElementById('updAllowProxy').checked),
        upstreamBaseUrl: (document.getElementById('updUpstreamUrl') && document.getElementById('updUpstreamUrl').value.trim()) || '',
        track: (document.getElementById('updTrack') && document.getElementById('updTrack').value) || 'stable',
        autoCheckIntervalMinutes: Number((document.getElementById('updIntervalMin') && document.getElementById('updIntervalMin').value) || 30)
      };
      saveBtn.disabled = true;
      try {
        state.updatesData = await api('/updates/config', { method: 'PUT', body: JSON.stringify(payload) });
        toast(t('更新配置已保存', 'Updates config saved'), 'success');
        renderPartial();
      } catch (e) {
        toast(e.message, 'danger');
      } finally {
        saveBtn.disabled = false;
      }
    };

    var syncBtn = document.getElementById('syncUpdatesBtn');
    if (syncBtn) syncBtn.onclick = async function () {
      syncBtn.disabled = true;
      try {
        var r = await api('/updates/sync', { method: 'POST', body: JSON.stringify({ notify: false }) });
        toast(t('版本清单同步完成', 'Update manifests synced') + (r && r.status && r.status.lastSyncedAt ? '' : ''), 'success');
        await loadUpdates();
        renderPartial();
      } catch (e) {
        toast(e.message, 'danger');
      } finally {
        syncBtn.disabled = false;
      }
    };

    var notifyBtn = document.getElementById('notifyUpdatesBtn');
    if (notifyBtn) notifyBtn.onclick = function () {
      var platEl = document.getElementById('updNotifyPlatform');
      var platform = (platEl && platEl.value) || 'all';
      confirmModal(
        t('推送更新通知', 'Push Update Notification'),
        t('确认向「', 'Send update notification to platform "') + esc(platform) + t('」所有在线客户端广播升级提示？', '"?'),
        async function () {
          try {
            var r = await api('/updates/notify', { method: 'POST', body: JSON.stringify({ platform: platform, force: true, locale: normalizeLang(state.lang) }) });
            toast(t('更新通知已广播', 'Update notification broadcasted') + (typeof r.notifiedCount === 'number' ? (' (' + r.notifiedCount + ')') : ''), 'success');
            await loadUpdates();
            renderPartial();
          } catch (e) { toast(e.message, 'danger'); }
        },
        { danger: false, confirmLabel: t('确认推送', 'Push Now') }
      );
    };
  }
`;
