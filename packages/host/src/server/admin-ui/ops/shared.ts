export const ADMIN_UI_OPS_SHARED_JS = `
  /* ========================== OPS HELPERS & SAFE FALLBACKS ========================== */
  function opsEnsureState() {
    if (typeof state.execBoxDraft === 'undefined') state.execBoxDraft = null;
    if (!Array.isArray(state.vncViewers)) state.vncViewers = [];
    if (!state.updatesData) state.updatesData = null;
    if (!Array.isArray(state.invites)) state.invites = [];
    if (!Array.isArray(state.securityAudit)) state.securityAudit = [];
    if (!state.auditSubTab) state.auditSubTab = 'rules';
    if (!state.diagSubTab) state.diagSubTab = 'system';
    if (!state.legacyMigrateRemoteDraft) {
      state.legacyMigrateRemoteDraft = {
        baseUrl: '',
        username: '',
        password: '',
        includeCredentials: true,
        includeTranscripts: true,
        includeAttachments: true,
        pauseImportedAutomations: true,
        rewriteDockerInternalHost: false
      };
    }
    if (!state.legacyMigrateArchiveDraft) {
      state.legacyMigrateArchiveDraft = {
        localPath: '',
        includeTranscripts: true,
        includeAttachments: true,
        pauseImportedAutomations: true,
        includeUsage: false,
        includeDevices: false,
        rewriteDockerInternalHost: false
      };
    }
    if (typeof state.pushTestFeedback === 'undefined') state.pushTestFeedback = null;
    if (typeof state.boxRegistry === 'undefined') state.boxRegistry = null;
    if (typeof state.instaboxResult === 'undefined') state.instaboxResult = null;
    if (!Array.isArray(state.instaboxMachines)) state.instaboxMachines = [];
    if (typeof state.instaboxAdvOpen === 'undefined') state.instaboxAdvOpen = false;
    if (typeof state.tenantBoxPolicy === 'undefined') state.tenantBoxPolicy = null;
    if (!Array.isArray(state.agents)) state.agents = [];
    if (!state.devicesFilter) state.devicesFilter = 'active';
    if (typeof state.devicesSummary === 'undefined') state.devicesSummary = null;
  }

  function opsFmtRelativeAge(ms) {
    var ts = Number(ms || 0);
    if (!ts || !isFinite(ts)) return '-';
    var diff = Math.max(0, Date.now() - ts);
    if (diff < 60000) return t('刚刚', 'just now');
    if (diff < 3600000) return Math.floor(diff / 60000) + t(' 分钟前', 'm ago');
    if (diff < 86400000) return Math.floor(diff / 3600000) + t(' 小时前', 'h ago');
    return Math.floor(diff / 86400000) + t(' 天前', 'd ago');
  }

  function opsBoxKindLabel(kind) {
    if (kind === 'local') return t('本机 Box', 'Local Box');
    if (kind === 'instabox') return t('Instabox 云电脑', 'Instabox Cloud');
    if (kind === 'remote') return t('远程执行节点', 'Remote Node');
    return String(kind || '-');
  }

  function opsBoxStatusBadgeHtml(status) {
    var s = String(status || 'unknown').toLowerCase();
    if (s === 'running') return '<span class="badge badge-success">' + t('运行中', 'Running') + '</span>';
    if (s === 'starting') return '<span class="badge badge-info">' + t('启动中', 'Starting') + '</span>';
    if (s === 'suspended' || s === 'stopped') return '<span class="badge badge-warning">' + (s === 'suspended' ? t('已休眠', 'Suspended') : t('已停止', 'Stopped')) + '</span>';
    if (s === 'disabled') return '<span class="badge">' + t('已停用', 'Disabled') + '</span>';
    if (s === 'unavailable' || s === 'error') return '<span class="badge badge-danger">' + t('不可用', 'Unavailable') + '</span>';
    return '<span class="badge">' + t('待检测', 'Unknown') + '</span>';
  }

  function opsPolicyModeLabel(mode) {
    if (mode === 'per-user') return t('每用户独立 Box', 'Per-User Box');
    if (mode === 'advanced') return t('进阶池 / 覆盖模式', 'Advanced Pool / Overrides');
    return t('共享默认 Box', 'Shared Default Box');
  }

  function opsBoxTargetText(box) {
    var ep = (box && box.endpoint) || {};
    return ep.execUrl || ep.url || (ep.host ? (ep.host + ':' + (ep.execPort || 1337)) : '-');
  }

  function opsBuildBoxSelectOptions(boxes, selectedVal, opts) {
    var o = opts || {};
    var cur = selectedVal || (o.includeDefault ? 'default' : '');
    var html = '';
    if (o.includeDefault) {
      html += '<option value="default"' + (cur === 'default' ? ' selected' : '') + '>' + esc(o.defaultLabel || t('跟随默认 / 用户 Box', 'Follow Default / User')) + '</option>';
    }
    var list = boxes || [];
    for (var i = 0; i < list.length; i++) {
      var bx = list[i];
      var lbl = bx.name + ' · ' + opsBoxKindLabel(bx.kind) + (bx.enabled === false ? (' (' + t('已停用', 'disabled') + ')') : '');
      html += '<option value="' + esc(bx.id) + '"' + (cur === bx.id ? ' selected' : '') + '>' + esc(lbl) + '</option>';
    }
    if (o.includeHost !== false) {
      html += '<option value="host"' + (cur === 'host' ? ' selected' : '') + '>' + esc(t('宿主机直跑 (host)', 'Host Direct (host)')) + '</option>';
    }
    if (o.includeNone !== false) {
      html += '<option value="none"' + (cur === 'none' ? ' selected' : '') + '>' + esc(t('不使用 Box (none)', 'No Box (none)')) + '</option>';
    }
    return html;
  }

  function opsChevSvg(up) {
    return '<svg class="ui-chev-svg" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="display:block;flex-shrink:0" aria-hidden="true">' +
      (up ? '<polyline points="18 15 12 9 6 15"/>' : '<polyline points="6 9 12 15 18 9"/>') +
      '</svg>';
  }
`;
