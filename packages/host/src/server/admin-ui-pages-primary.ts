export const ADMIN_UI_PAGES_PRIMARY_JS = `
  /* ========================== PRIMARY PAGES: OVERVIEW, USAGE, TASKS, BOTS ========================== */

  function navGo(page, tab) {
    if (typeof navigate === 'function') {
      navigate(page, tab);
      return;
    }
    state.page = page;
    state.sidebarOpen = false;
    try { localStorage.setItem('rokbot_admin_page', page); } catch (e) {}
    if (tab && page === 'diagnostics') state.diagSubTab = tab;
    if (tab && page === 'tasks') state.tasksSubTab = tab;
    if (tab && page === 'connectors') { state.extSubTab = tab; state.connSubTab = tab; }
    if (tab && page === 'models') state.modelsSubTab = tab;
    render();
    if (typeof loadPageData === 'function') loadPageData(page);
  }

  function fmtBoxModeLabel(rawMode, defaultBox) {
    var m = String(rawMode || '').toLowerCase().trim();
    if (!m) return t('未配置', 'Not configured');
    if (m === 'local' || m === 'native') return t('本机 Box', 'Local Box');
    if (m === 'host') return t('宿主模式', 'Host Mode');
    if (m === 'none' || m === 'disabled' || m === 'off') return t('无 Box', 'No Box');
    if (m === 'remote' || m === 'ssh' || m === 'docker' || m === 'sandbox' || m === 'box') {
      if (defaultBox && defaultBox.kind === 'local') return t('本机 Box', 'Local Box');
      if (defaultBox && defaultBox.kind === 'instabox') return t('Instabox 云电脑', 'Instabox');
      if (defaultBox && defaultBox.kind === 'remote') return t('远程执行节点', 'Remote Node');
      return t('本机 / 容器 Box', 'Local / Container Box');
    }
    if (m === 'cua') return t('桌面 CUA', 'Desktop CUA');
    return String(rawMode);
  }

  function fmtDurationMs(ms) {
    var n = Number(ms || 0);
    if (!isFinite(n) || n <= 0) return '-';
    if (n < 1000) return Math.round(n) + 'ms';
    return (n / 1000).toFixed(n >= 10000 ? 1 : 2) + 's';
  }

  /* ========================== 1. OVERVIEW PAGE ========================== */
  async function loadOverview() {
    var range = state.overviewRange || 'today';
    try {
      var ov = await api('/overview?range=' + encodeURIComponent(range));
      state.overview = ov;
      if (ov && typeof ov.demoLlm === 'boolean') {
        state.status = state.status || {};
        state.status.demoLlm = ov.demoLlm;
      }
      if (ov && ov.boxConfig && !state.boxConfig) {
        state.boxConfig = ov.boxConfig;
      }
      return;
    } catch (e) {
      if (e && e.status && e.status !== 404) throw e;
    }
    var res = await Promise.all([
      api('/diagnostics').catch(function () { return {}; }),
      api('/agents').catch(function () { return { agents: [] }; }),
      api('/devices').catch(function () { return { devices: [] }; }),
      api('/boxes').catch(function () { return { boxes: [] }; }),
      api('/computers').catch(function () { return { computers: [] }; }),
      api('/box/config').catch(function () { return null; }),
      api('/connectors').catch(function () { return { connectors: [] }; })
    ]);
    var computers = res[4].computers || [];
    var agents = res[1].agents || [];
    var devices = res[2].devices || [];
    var boxCfg = res[5];
    var conns = res[6].connectors || res[6].items || [];
    var activeDevs = devices.filter(function (d) { return !d.revokedAtMs; }).length;
    state.boxConfig = boxCfg;
    state.overview = {
      diagnostics: res[0],
      agents: agents,
      bots: agents,
      devices: devices,
      devicesCount: activeDevs,
      boxes: res[3].boxes || [],
      computers: computers,
      connectedDesktopsCount: computers.filter(function (c) { return c.connected !== false; }).length,
      activeBotsCount: agents.filter(function (a) { return a.isRunning; }).length,
      demoLlm: Boolean(state.status && state.status.demoLlm),
      tokenUsage: {
        today: { totalTokens: 0, requests: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0 },
        d7: { totalTokens: 0, requests: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0 },
        d30: { totalTokens: 0, requests: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0 },
        hourlyBuckets: [],
        dailyBuckets: [],
        byModel: []
      },
      connectorsSummary: {
        total: conns.length,
        connected: conns.filter(function (c) { return c.status === 'connected' || c.enabled; }).length
      },
      moduleSummaries: {
        boxMode: boxCfg && boxCfg.mode ? boxCfg.mode : ''
      }
    };
  }

  function renderOverviewPage() {
    var ov = state.overview || {};
    var tu = ov.tokenUsage || {};
    var diag = ov.diagnostics || {};
    var ms = ov.moduleSummaries || {};
    var agents = ov.agents || ov.bots || [];
    var runningAgents = agents.filter(function (a) { return a.isRunning; });
    var activeBotsCount = ov.activeBotsCount != null ? Number(ov.activeBotsCount) : runningAgents.length;
    var heroBots = (runningAgents.length > 0 ? runningAgents : agents).slice(0, 4);

    var kpis = ov.kpis || {};
    var kToday = normKpi(tu.today || kpis.today || ov.today);
    var byModel = ov.byModel || tu.byModel || ov.modelShares || [];

    var isDemoLlm = typeof ov.demoLlm === 'boolean'
      ? ov.demoLlm
      : Boolean(state.status && state.status.demoLlm);

    var devicesList = ov.devices || [];
    var devicesCount = ov.devicesCount != null
      ? Number(ov.devicesCount)
      : (devicesList.filter(function (d) { return !d.revokedAtMs; }).length || Number(diag.activeDevices || 0));

    var computers = ov.computers || ov.boxes || [];
    var connectedDesktopsCount = ov.connectedDesktopsCount != null
      ? Number(ov.connectedDesktopsCount)
      : computers.filter(function (c) { return c.connected !== false; }).length;

    var rawBoxMode = ms.boxMode || (ov.boxConfig && ov.boxConfig.mode) || (state.boxConfig && state.boxConfig.mode) || '';
    var boxModeLabel = fmtBoxModeLabel(rawBoxMode, ms.defaultBox || (ov.boxConfig && ov.boxConfig.defaultBox) || null);
    var boxReady = Boolean(rawBoxMode);

    var uptimeSec = Number(ov.uptimeSec != null ? ov.uptimeSec : (diag.uptimeSec != null ? diag.uptimeSec : (state.status && state.status.uptimeSec) || 0));
    var uptimeStr = uptimeSec > 0 ? fmtUptime(uptimeSec) : t('运行正常', 'Online');

    var heroBadgeHtml = '';
    var heroHeadline = '';
    var heroSub = '';
    var heroActionsHtml = '';
    if (isDemoLlm) {
      heroBadgeHtml = '<span class="badge badge-warning ov-hero-badge">' + esc(t('待完成配置 · Demo LLM', 'Setup Needed · Demo LLM')) + '</span>';
      heroHeadline = t('还差 1 步，接入真实对话模型', '1 step left: connect a real LLM');
      heroSub = t('当前使用内置 Demo LLM 响应。配置 OpenAI、Claude、DeepSeek 或 OAuth 账号即可开启完整能力。', 'Currently running on Demo LLM. Connect OpenAI, Claude, DeepSeek, or an OAuth account to unlock full capability.');
      heroActionsHtml =
        '<button type="button" class="btn btn-pill" data-nav-go="models">' + esc(t('立即配置模型 →', 'Configure Models →')) + '</button>' +
        '<a href="/web/" class="btn btn-secondary btn-pill">' + esc(t('打开工作区 /web/', 'Open Workspace /web/')) + '</a>';
    } else if (activeBotsCount > 0) {
      heroBadgeHtml = '<span class="badge badge-success ov-hero-badge">' + esc(t('运行中 · Real LLM', 'Active · Real LLM')) + '</span>';
      heroHeadline = t(activeBotsCount + ' 个 Bot 正在工作', activeBotsCount + ' Bot(s) working');
      heroSub = t('今日已消耗 ', 'Today: ') + fmtTokens(kToday.totalTokens) + ' Token · ' + (kToday.requests || 0) + t(' 次请求', ' requests');
      heroActionsHtml =
        '<button type="button" class="btn btn-pill" data-nav-go="tasks">' + esc(t('查看任务进度 →', 'View Live Tasks →')) + '</button>' +
        '<a href="/web/" class="btn btn-secondary btn-pill">' + esc(t('打开工作区 /web/', 'Open Workspace /web/')) + '</a>';
    } else {
      heroBadgeHtml = '<span class="badge badge-success ov-hero-badge">' + esc(t('已就绪 · Real LLM', 'Ready · Real LLM')) + '</span>';
      heroHeadline = t('Host 已就绪', 'Host Ready');
      heroSub = t('今日 ', 'Today ') + fmtTokens(kToday.totalTokens) + ' Token · ' + (kToday.requests || 0) + t(' 次请求 · 共 ', ' requests · ') + agents.length + t(' 个 Bot', ' Bot(s)');
      heroActionsHtml =
        '<button type="button" class="btn btn-pill" data-nav-go="bots">' + esc(t('管理 Bot 与权限 →', 'Manage Bots →')) + '</button>' +
        '<a href="/web/" class="btn btn-secondary btn-pill">' + esc(t('打开工作区 /web/', 'Open Workspace /web/')) + '</a>';
    }

    var heroPebblesHtml = heroBots.map(function (b) {
      return (
        '<div class="ov-hero-pebble" title="' + esc(b.name || b.id) + '">' +
        RokBotSvg.botAvatar(b.avatarStyle || 'orb', b.avatarColor || 'blue', 36, b.avatarShape) +
        '</div>'
      );
    }).join('');

    var checkStep1Done = true;
    var checkStep2Done = !isDemoLlm;
    var checkStep3Done = boxReady;
    var checkStep4Done = devicesCount > 0;
    var doneCount = (checkStep1Done ? 1 : 0) + (checkStep2Done ? 1 : 0) + (checkStep3Done ? 1 : 0) + (checkStep4Done ? 1 : 0);
    var allDone = doneCount === 4;

    var renderCheckItem = function (done, tone, title, desc, actionLabel, navTarget, navTab) {
      var dotHtml = done
        ? '<span class="ov-step-dot is-done" aria-hidden="true">&#10003;</span>'
        : (tone === 'amber'
            ? '<span class="ov-step-dot is-amber" aria-hidden="true"></span>'
            : '<span class="ov-step-dot is-pending" aria-hidden="true"></span>');
      var actionHtml = done
        ? '<span class="badge badge-success">' + esc(actionLabel) + '</span>'
        : '<button type="button" class="btn ' + (tone === 'amber' ? '' : 'btn-secondary') + ' btn-xs" data-nav-go="' + esc(navTarget) + '"' + (navTab ? ' data-nav-tab="' + esc(navTab) + '"' : '') + '>' + esc(actionLabel) + '</button>';
      return (
        '<div class="ov-check-row' + (done ? ' is-done' : '') + '">' +
        '<div class="row" style="gap:10px;min-width:0;flex:1;flex-wrap:nowrap">' +
        dotHtml +
        '<div style="min-width:0">' +
        '<div style="font-size:13.5px;font-weight:600">' + esc(title) + '</div>' +
        (desc ? '<div style="font-size:12px;color:var(--text-secondary)">' + esc(desc) + '</div>' : '') +
        '</div>' +
        '</div>' +
        actionHtml +
        '</div>'
      );
    };

    var checklistRowsHtml =
      renderCheckItem(checkStep1Done, 'done', t('1. 管理员账号已创建', '1. Admin account created'), t('控制台登录与权限校验已启用', 'Console login and access control enabled'), t('已完成', 'Done'), 'users') +
      renderCheckItem(checkStep2Done, 'amber', t('2. 接入对话模型', '2. Connect a chat model'), isDemoLlm ? t('当前为 Demo LLM，接入真实模型后可正常对话', 'Currently on Demo LLM; connect a real model to chat') : t('已接入真实对话模型与路由', 'Real LLM provider & routing active'), isDemoLlm ? t('去配置 →', 'Configure →') : t('已完成', 'Done'), 'models') +
      renderCheckItem(checkStep3Done, 'pending', t('3. 执行环境', '3. Execution environment'), t('当前模式：', 'Current mode: ') + boxModeLabel, boxReady ? t('已就绪', 'Ready') : t('去配置', 'Configure'), 'network') +
      renderCheckItem(checkStep4Done, 'pending', t('4. 连接客户端设备', '4. Connect client device'), devicesCount > 0 ? (devicesCount + t(' 台活跃设备已接入', ' active device(s) connected')) : t('使用配对码或扫码绑定桌面端 / 移动端', 'Pair desktop or mobile clients via OTP / QR'), devicesCount > 0 ? t('已连接', 'Connected') : t('去连接', 'Connect'), 'devices');

    var checklistCardHtml = allDone
      ? '<details class="card ov-checklist-collapsed" style="margin-bottom:14px">' +
        '<summary class="row" style="cursor:pointer;justify-content:space-between;list-style:none">' +
        '<div class="row" style="gap:8px"><span class="ov-step-dot is-done" aria-hidden="true">&#10003;</span><strong style="font-size:13.5px">' + esc(t('新手引导 · 全部 4 项已完成', 'Onboarding · All 4 steps complete')) + '</strong></div>' +
        '<div class="row" style="gap:8px"><button type="button" class="btn btn-secondary btn-xs" data-nav-go="diagnostics" data-nav-tab="migrate">' + esc(t('从旧版 Host 迁移', 'Migrate Legacy Host')) + '</button><span class="badge badge-success">4 / 4</span></div>' +
        '</summary>' +
        '<div class="ov-checklist-body" style="margin-top:10px">' + checklistRowsHtml + '</div>' +
        '</details>'
      : '<div class="card ov-checklist-card" style="margin-bottom:14px">' +
        '<div class="row" style="justify-content:space-between;margin-bottom:10px;gap:10px">' +
        '<div class="row" style="gap:8px"><strong style="font-size:14.5px">' + esc(t('新手引导 · 快速完成部署', 'Onboarding · Quick Setup')) + '</strong><span class="badge badge-info">' + doneCount + ' / 4</span></div>' +
        '<button type="button" class="btn btn-secondary btn-xs" data-nav-go="diagnostics" data-nav-tab="migrate">' + esc(t('从旧版 Host 迁移', 'Migrate Legacy Host')) + '</button>' +
        '</div>' +
        '<div class="ov-checklist-body">' + checklistRowsHtml + '</div>' +
        '</div>';

    var connSum = ov.connectorsSummary || {};
    var mediaOk = Boolean(ms.mediaConfigured || ms.voiceEnabled || ms.mediaReady);
    var autoApproveOn = Boolean(ms.autoApproveEnabled);
    var updateBadge = ms.updateAvailable
      ? '<span class="badge badge-warning">' + esc(t('有新版本', 'Update ready')) + '</span>'
      : '<span class="badge">' + esc(ms.updateChannel || t('稳定通道', 'Stable')) + '</span>';
    var connCountText = connSum.connected != null
      ? (connSum.connected + (connSum.total != null ? (' / ' + connSum.total) : '') + t(' 已连', ' active'))
      : (ms.connectorsCount != null ? (ms.connectorsCount + t(' 个已装', ' installed')) : t('查看工具', 'Manage'));

    var renderModRow = function (iconKey, title, sub, badgeHtml, navTarget, navTab) {
      return (
        '<button type="button" class="list-row ov-mod-row" style="width:100%;border:0;border-bottom:1px solid var(--border-subtle);background:transparent;text-align:left;cursor:pointer" data-nav-go="' + esc(navTarget) + '"' + (navTab ? ' data-nav-tab="' + esc(navTab) + '"' : '') + '>' +
        '<div class="row" style="gap:10px;min-width:0;flex:1;flex-wrap:nowrap">' +
        '<span class="icon-tile" style="width:32px;height:32px;border-radius:9px">' + RokBotSvg.icon(iconKey, 15) + '</span>' +
        '<div style="min-width:0">' +
        '<div style="font-size:13.5px;font-weight:600">' + esc(title) + '</div>' +
        '<div style="font-size:12px;color:var(--text-muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(sub) + '</div>' +
        '</div>' +
        '</div>' +
        '<div class="row" style="gap:6px;flex-wrap:nowrap">' + badgeHtml + '<span style="color:var(--text-muted);font-size:13px">&#8250;</span></div>' +
        '</button>'
      );
    };

    var leftModulesHtml =
      renderModRow('models', t('模型与路由', 'Models & Routing'), isDemoLlm ? t('尚未接入真实模型 API / OAuth', 'No real model API / OAuth connected') : t('主路由与备用链运行中', 'Primary & fallback routing active'), isDemoLlm ? '<span class="badge badge-warning">Demo LLM</span>' : '<span class="badge badge-success">' + esc(t('已就绪', 'Ready')) + '</span>', 'models') +
      renderModRow('media', t('语音与媒体', 'Voice & Media'), t('实时语音、STT/TTS、生图与搜索', 'Realtime voice, STT/TTS, image & search'), mediaOk ? '<span class="badge badge-success">' + esc(t('已配置', 'Configured')) + '</span>' : '<span class="badge">' + esc(t('按需启用', 'Optional')) + '</span>', 'media') +
      renderModRow('connectors', t('扩展与工具', 'Extensions & Tools'), t('连接器、MCP、UI 插件与定时技能', 'Connectors, MCP, UI plugins & skills'), '<span class="badge">' + esc(connCountText) + '</span>', 'connectors');

    var rightModulesHtml =
      renderModRow('diagnostics', t('客户端更新', 'Client Updates'), t('桌面端与移动端发布通道', 'Desktop & mobile release channels'), updateBadge, 'updates') +
      renderModRow('desktop', t('执行与网络', 'Execution & Network'), t('Box 执行模式、代理与公开地址', 'Box mode, proxy & public URL'), '<span class="badge' + (boxReady ? ' badge-info' : '') + '">' + esc(boxModeLabel) + '</span>', 'network') +
      renderModRow('audit', t('自动审批', 'Auto-Approve'), t('工具调用安全审核规则与日志', 'Tool approval rules & audit log'), autoApproveOn ? '<span class="badge badge-success">' + esc(t('已开启', 'Enabled')) + '</span>' : '<span class="badge">' + esc(t('按需开启', 'Standby')) + '</span>', 'audit');

    var gran = state.chartGranularity === 'day' ? 'day' : 'hour';

    return (
      '<section data-page="overview">' +
      '<div class="card hero-banner ov-hero" style="margin-bottom:14px;padding:22px 24px">' +
      '<div style="flex:1;min-width:0">' +
      '<div style="margin-bottom:10px">' + heroBadgeHtml + '</div>' +
      '<h1 class="hero-headline ov-hero-headline" style="font-size:30px;line-height:1.2">' + esc(heroHeadline) + '</h1>' +
      '<p class="hero-sub" style="margin:8px 0 16px;max-width:560px">' + esc(heroSub) + '</p>' +
      '<div class="row" style="gap:8px">' + heroActionsHtml + '</div>' +
      '</div>' +
      '<div class="ov-hero-visual" style="display:flex;flex-direction:column;align-items:center;gap:10px;flex-shrink:0">' +
      RokBotSvg.livingLogo(92, 'ov-hero-logo', true) +
      (heroPebblesHtml ? '<div class="row" style="gap:6px;justify-content:center;flex-wrap:nowrap">' + heroPebblesHtml + '</div>' : '') +
      '</div>' +
      '</div>' +

      checklistCardHtml +

      '<div class="kpi-grid-4" style="margin-bottom:14px">' +
      '<div class="kpi-card"><div class="kpi-label">' + esc(t('Host 状态', 'Host Status')) + '</div><div class="kpi-value" style="color:var(--success)">' + esc(t('运行中', 'Running')) + '</div><div class="kpi-sub">' + esc(uptimeStr) + '</div></div>' +
      '<div class="kpi-card"><div class="kpi-label">' + esc(t('今日 Token', 'Today Tokens')) + '</div><div class="kpi-value">' + esc(fmtTokens(kToday.totalTokens)) + '</div><div class="kpi-sub">' + esc((kToday.requests || 0) + t(' 次请求', ' requests')) + '</div></div>' +
      '<div class="kpi-card"><div class="kpi-label">' + esc(t('活跃设备', 'Active Devices')) + '</div><div class="kpi-value">' + esc(String(ov.recentDevicesCount != null ? ov.recentDevicesCount : devicesCount)) + '</div><div class="kpi-sub">' + esc(ov.onlineDevicesCount != null ? (t('在线 ', 'Online ') + ov.onlineDevicesCount + ' · ' + t('历史 ', 'Total ') + devicesCount) : (connectedDesktopsCount + t(' 个桌面节点', ' desktop node(s)'))) + '</div></div>' +
      '<div class="kpi-card"><div class="kpi-label">' + esc(t('执行环境', 'Execution Env')) + '</div><div class="kpi-value" style="font-size:19px">' + esc(boxModeLabel) + '</div><div class="kpi-sub">' + esc(rawBoxMode ? String(rawBoxMode) : t('点击模块快览配置', 'Configure below')) + '</div></div>' +
      '</div>' +

      '<div class="section-head" style="margin-top:6px"><span class="section-title">' + esc(t('模块状态快览', 'Module Status')) + '</span><span style="font-size:12px;color:var(--text-muted)">' + esc(t('点击任一模块直达配置', 'Click any row to configure')) + '</span></div>' +
      '<div class="grid-2" style="margin-bottom:14px">' +
      '<div class="card-flush">' + leftModulesHtml + '</div>' +
      '<div class="card-flush">' + rightModulesHtml + '</div>' +
      '</div>' +

      '<div class="card">' +
      '<div class="row" style="margin-bottom:10px">' +
      '<strong style="font-size:13.5px">' + esc(gran === 'hour' ? t('每小时 Token 趋势', 'Hourly Token Trend') : t('每日 Token 趋势', 'Daily Token Trend')) + '</strong>' +
      '<span class="spacer"></span>' +
      '<button type="button" class="pill-btn' + (gran === 'hour' ? ' active' : '') + '" data-gran="hour">' + esc(t('按小时', 'Hourly')) + '</button>' +
      '<button type="button" class="pill-btn' + (gran === 'day' ? ' active' : '') + '" data-gran="day">' + esc(t('按天', 'Daily')) + '</button>' +
      '<button type="button" class="btn btn-ghost btn-xs" data-nav-go="usage">' + esc(t('详细报表 →', 'Full Report →')) + '</button>' +
      '</div>' +
      renderStackedBarChart(ov) +
      (byModel.length > 0 ? '<div style="margin-top:12px;padding-top:12px;border-top:1px solid var(--border-subtle)">' + renderModelShareBars(byModel) + '</div>' : '') +
      '</div>' +
      '</section>'
    );
  }

  function bindOverviewEvents() {
    var gBtns = document.querySelectorAll('[data-gran]');
    for (var j = 0; j < gBtns.length; j++) {
      gBtns[j].onclick = function () {
        state.chartGranularity = this.getAttribute('data-gran');
        render();
      };
    }
    var rBtns = document.querySelectorAll('[data-ov-range]');
    for (var r = 0; r < rBtns.length; r++) {
      rBtns[r].onclick = function () {
        state.overviewRange = this.getAttribute('data-ov-range');
        if (typeof loadPageData === 'function') loadPageData('overview');
      };
    }
    var navBtns = document.querySelectorAll('[data-nav-go]');
    for (var i = 0; i < navBtns.length; i++) {
      navBtns[i].onclick = function (e) {
        if (e && e.stopPropagation) e.stopPropagation();
        var target = this.getAttribute('data-nav-go');
        var tab = this.getAttribute('data-nav-tab') || undefined;
        if (target) navGo(target, tab);
      };
    }
  }

  /* ========================== 2. USAGE REPORT PAGE ========================== */
  function ensureUsageState() {
    if (!state.usageRange) state.usageRange = '7d';
    if (!state.usageFilters) state.usageFilters = { agentId: '', model: '', providerId: '', kind: '', role: '', status: '' };
    if (state.usageOffset == null) state.usageOffset = 0;
    if (!state.usageLimit) state.usageLimit = 25;
  }

  function adminKindLabel(kind) {
    var k = String(kind || 'chat').toLowerCase();
    var map = {
      chat: ['主线程对话', 'Main Chat'],
      subagent: ['工作子线程', 'Workers'],
      worker: ['工作子线程', 'Workers'],
      decision: ['智能决策', 'Decision'],
      classifier: ['智能决策', 'Decision'],
      routing: ['智能决策', 'Decision'],
      sidecar: ['旁路快回复', 'Quick Sidecar'],
      compaction: ['压缩摘要', 'Compaction'],
      compact: ['压缩摘要', 'Compaction'],
      summary: ['压缩摘要', 'Compaction'],
      memory: ['记忆', 'Memory'],
      voice: ['语音', 'Voice'],
      'voice-call': ['语音', 'Voice'],
      review: ['自动审查', 'Auto Review'],
      suggestions: ['输入建议', 'Suggestions'],
      proactive: ['主动互动', 'Proactive'],
      automation: ['例行任务', 'Routine'],
      title: ['标题', 'Title']
    };
    var hit = map[k];
    return hit ? t(hit[0], hit[1]) : (kind || t('其他', 'Other'));
  }

  async function loadUsage() {
    ensureUsageState();
    var f = state.usageFilters;
    var tz = '';
    try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (e) {}
    var qs = 'range=' + encodeURIComponent(state.usageRange) +
      '&offset=' + encodeURIComponent(String(state.usageOffset || 0)) +
      '&limit=' + encodeURIComponent(String(state.usageLimit || 25));
    if (tz) qs += '&timeZone=' + encodeURIComponent(tz);
    if (f.agentId) qs += '&agentId=' + encodeURIComponent(f.agentId);
    if (f.model) qs += '&model=' + encodeURIComponent(f.model);
    if (f.providerId) qs += '&providerId=' + encodeURIComponent(f.providerId);
    if (f.kind) qs += '&kind=' + encodeURIComponent(f.kind);
    if (f.role) qs += '&role=' + encodeURIComponent(f.role);
    if (f.status) qs += '&status=' + encodeURIComponent(f.status);

    state._usageReqSeq = (state._usageReqSeq || 0) + 1;
    var reqSeq = state._usageReqSeq;

    var res = await Promise.all([
      api('/usage/report?' + qs).catch(function () { return null; }),
      (state.bots && state.bots.length > 0) ? Promise.resolve(null) : api('/agents').catch(function () { return { agents: [] }; }),
      state.modelResp ? Promise.resolve(null) : api('/model').catch(function () { return null; })
    ]);
    if (reqSeq !== state._usageReqSeq) return;
    state.usageReport = res[0] || { items: [], total: 0, summary: {}, buckets: [], byModel: [], facets: {} };
    if (res[1] && res[1].agents) state.bots = res[1].agents;
    if (res[2]) state.modelResp = res[2];
  }

  function renderUsagePage() {
    ensureUsageState();
    var rep = state.usageReport || {};
    var sum = rep.summary || rep.totals || {};
    var items = rep.items || rep.rows || [];
    var totalRows = Number(rep.total != null ? rep.total : items.length);
    var offset = Number(state.usageOffset || 0);
    var limit = Number(state.usageLimit || 25);
    var totalTokens = Number(sum.totalTokens != null ? sum.totalTokens : (Number(sum.input || sum.inputTokens || 0) + Number(sum.output || sum.outputTokens || 0)));
    var inputTok = Number(sum.inputTokens != null ? sum.inputTokens : (sum.input || 0));
    var cachedTok = Number(sum.cachedTokens != null ? sum.cachedTokens : (sum.cached || 0));
    var reqCount = Number(sum.requests != null ? sum.requests : totalRows);
    var cacheRate = sum.cacheHitRate != null
      ? Math.round(Number(sum.cacheHitRate) * (Number(sum.cacheHitRate) <= 1 ? 100 : 1))
      : (inputTok > 0 ? Math.round((cachedTok / inputTok) * 100) : 0);
    var avgDur = Number(sum.avgDurationMs != null ? sum.avgDurationMs : (sum.averageDurationMs || 0));
    var fmtCostUsd = function (v) {
      if (v == null || !Number.isFinite(Number(v))) return '—';
      var n = Number(v);
      if (n === 0) return '$0.00';
      if (n < 0.0001) return '<$0.0001';
      if (n < 0.01) return '$' + n.toFixed(4);
      if (n < 1) return '$' + n.toFixed(3);
      return '$' + n.toFixed(2);
    };
    var totalCost = sum.cost != null ? Number(sum.cost) : null;
    var costRecorded = Number(sum.costRecorded || 0);
    var costSub = costRecorded > 0
      ? (reqCount > 0 ? (Math.round((costRecorded / reqCount) * 100) + '% ' + t('已计价', 'priced')) : t('参考价估算', 'est.'))
      : t('未匹配价格', 'unpriced');

    var fmtTokenShort = function (n) {
      var v = Number(n || 0);
      if (!isFinite(v) || v <= 0) return '0';
      var abs = Math.abs(v);
      if (abs < 1000) return String(Math.round(v));
      if (abs >= 999500000) {
        var b = v / 1000000000;
        return (b >= 10 ? String(Math.round(b)) : b.toFixed(1).replace(/\\.0$/, '')) + 'B';
      }
      if (abs >= 999500) {
        var m = v / 1000000;
        return (m >= 10 ? String(Math.round(m)) : m.toFixed(1).replace(/\\.0$/, '')) + 'M';
      }
      var k = v / 1000;
      return (k >= 100 ? String(Math.round(k)) : k.toFixed(1).replace(/\\.0$/, '')) + 'K';
    };
    var fmtCacheHit = function (rate, cached, input) {
      var r = (rate != null && isFinite(Number(rate)) && Number(rate) >= 0)
        ? Math.min(1, Number(rate))
        : (Number(input || 0) > 0 ? Math.min(1, Math.max(0, Number(cached || 0) / Number(input))) : null);
      if (r == null) return '—';
      var pct = r * 100;
      if (pct <= 0) return '0%';
      if (pct < 1) return pct.toFixed(1) + '%';
      return Math.round(pct) + '%';
    };
    var fmtTtft = function (ms) {
      if (ms == null || !isFinite(Number(ms)) || Number(ms) < 0) return '—';
      var n = Number(ms);
      if (n < 1000) return Math.round(n) + 'ms';
      return (n / 1000).toFixed(n >= 10000 ? 1 : 2).replace(/\\.?0+$/, '') + 's';
    };
    var fmtSpeedTps = function (item) {
      var tps = (item.outputTokensPerSec != null && isFinite(Number(item.outputTokensPerSec)) && Number(item.outputTokensPerSec) > 0)
        ? Number(item.outputTokensPerSec)
        : null;
      if (tps == null) {
        var outTok = Number(item.output || item.outputTokens || 0);
        var genMs = (item.generationMs != null && isFinite(Number(item.generationMs)) && Number(item.generationMs) > 0)
          ? Number(item.generationMs)
          : null;
        var durMs = (item.durationMs != null && isFinite(Number(item.durationMs)) && Number(item.durationMs) > 0)
          ? Number(item.durationMs)
          : null;
        var effMs = (genMs != null && !(genMs <= 1 && durMs != null && durMs > 50)) ? genMs : durMs;
        if (outTok > 0 && effMs != null && effMs > 0) {
          tps = Math.round((outTok / (effMs / 1000)) * 10) / 10;
        }
      }
      if (tps == null || !isFinite(tps) || tps <= 0) return '—';
      return (tps >= 100 ? Math.round(tps) : tps.toFixed(1)) + ' tok/s';
    };

    var facets = rep.facets || rep.filterOptions || rep.options || {};
    var botOpts = (state.bots || []).map(function (b) { return { id: b.id, label: b.name || b.id }; });
    var botSeen = {};
    botOpts.forEach(function (b) { botSeen[b.id] = true; });
    (facets.bots || facets.agent || []).forEach(function (b) {
      var id = typeof b === 'string' ? b : (b && (b.key || b.id || b.value));
      if (!id || id === '(none)' || botSeen[id]) return;
      botSeen[id] = true;
      botOpts.push({ id: id, label: (typeof b === 'object' && b && b.label) ? b.label : id });
    });
    var modelSet = {};
    (facets.models || facets.model || []).forEach(function (m) {
      var v = typeof m === 'string' ? m : (m && (m.key || m.id || m.value || m.label));
      if (v && v !== '(none)') modelSet[v] = true;
    });
    ((state.modelResp && state.modelResp.config && state.modelResp.config.profiles) || []).forEach(function (p) { if (p && p.model) modelSet[p.model] = true; });
    items.forEach(function (it) { if (it && it.model) modelSet[it.model] = true; });
    var provSet = {};
    (facets.providers || facets.provider || []).forEach(function (p) {
      var v = typeof p === 'string' ? p : (p && (p.key || p.id || p.value));
      if (v && v !== '(none)') provSet[v] = (typeof p === 'object' && p && p.label) ? p.label : v;
    });
    ((state.modelResp && state.modelResp.config && state.modelResp.config.providers) || []).forEach(function (p) { if (p && p.id) provSet[p.id] = p.name || p.id; });
    items.forEach(function (it) { if (it && it.providerId && !provSet[it.providerId]) provSet[it.providerId] = it.providerId; });

    var f = state.usageFilters;
    var rangePills = [
      { id: 'today', zh: '今天', en: 'Today' },
      { id: '7d', zh: '近 7 天', en: '7 Days' },
      { id: '30d', zh: '近 30 天', en: '30 Days' },
      { id: 'all', zh: '全部', en: 'All' }
    ].map(function (rp) {
      return '<button type="button" class="pill-btn' + (state.usageRange === rp.id ? ' active' : '') + '" data-usage-range="' + rp.id + '">' + esc(t(rp.zh, rp.en)) + '</button>';
    }).join('');

    var chartObj = {
      tokenUsage: {
        hourlyBuckets: rep.hourlyBuckets || rep.buckets || [],
        dailyBuckets: rep.dailyBuckets || rep.buckets || []
      },
      buckets: rep.buckets || []
    };
    var byModel = rep.byModel || rep.models || (rep.dimensions && rep.dimensions.model) || [];
    var csvTz = '';
    try { csvTz = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (e) {}
    var csvUrl = '/admin/api/usage/export.csv?range=' + encodeURIComponent(state.usageRange);
    if (csvTz) csvUrl += '&timeZone=' + encodeURIComponent(csvTz);
    if (f.agentId) csvUrl += '&agentId=' + encodeURIComponent(f.agentId);
    if (f.model) csvUrl += '&model=' + encodeURIComponent(f.model);
    if (f.providerId) csvUrl += '&providerId=' + encodeURIComponent(f.providerId);
    if (f.kind) csvUrl += '&kind=' + encodeURIComponent(f.kind);
    if (f.role) csvUrl += '&role=' + encodeURIComponent(f.role);
    if (f.status) csvUrl += '&status=' + encodeURIComponent(f.status);
    var kindSet = { chat: true, subagent: true, decision: true, sidecar: true, compaction: true, summary: true, voice: true, review: true };
    (facets.kinds || facets.kind || []).forEach(function (k) {
      var v = typeof k === 'string' ? k : (k && (k.key || k.id || k.value));
      if (v && v !== '(none)') kindSet[v] = true;
    });
    var roleBreakdown = Array.isArray(rep.roleBreakdown) ? rep.roleBreakdown : [];
    var roleCardsHtml = roleBreakdown.length > 0
      ? '<div class="grid-4" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:10px;margin-bottom:14px">' +
        roleBreakdown.map(function (rb) {
          var isActive = f.role === rb.role;
          var rTok = Number(rb.total || 0);
          var rShare = Math.round(Number(rb.share || 0) * 100);
          var rIn = Number(rb.input || 0);
          var rCached = Number(rb.cached || 0);
          var rCacheTxt = rb.cacheHitRate != null
            ? (Math.round(Number(rb.cacheHitRate) * 100) + '%')
            : (rIn > 0 ? (Math.round((rCached / rIn) * 100) + '%') : '—');
          var rLatTxt = rb.avgDurationMs != null && Number(rb.avgDurationMs) > 0 ? fmtDurationMs(rb.avgDurationMs) : '—';
          return '<button type="button" class="kpi-card" data-usage-role="' + esc(rb.role) + '" style="text-align:left;cursor:pointer;' + (isActive ? 'border-color:var(--accent);box-shadow:0 0 0 1px var(--accent);' : '') + '">' +
            '<div class="row" style="justify-content:space-between;align-items:center">' +
              '<span class="kpi-label">' + esc(t(rb.labelZh || rb.role, rb.labelEn || rb.role)) + '</span>' +
              '<span class="badge">' + rShare + '%</span>' +
            '</div>' +
            '<div class="kpi-value" style="font-size:18px;margin-top:4px">' + esc(fmtTokenShort(rTok)) + ' <span style="font-size:11px;font-weight:500;color:var(--text-muted)">' + esc(fmtCostUsd(rb.cost)) + '</span></div>' +
            '<div style="font-size:11px;color:var(--text-muted);margin-top:4px">' + esc(t('缓存 ', 'Cache ')) + esc(rCacheTxt) + ' · ' + esc(t('耗时 ', 'Lat ')) + esc(rLatTxt) + ' · ' + esc(String(rb.requests || 0)) + ' req</div>' +
          '</button>';
        }).join('') +
        '</div>'
      : '';
    var rowsHtml = items.map(function (r) {
      var st = String(r.status || 'ok').toLowerCase();
      var okBadge = (st === 'ok' || st === 'success' || st === 'completed')
        ? '<span class="badge badge-success">OK</span>'
        : '<span class="badge badge-danger">' + esc(r.status || 'ERR') + '</span>';
      var rIn = Number(r.input || r.inputTokens || 0);
      var rOut = Number(r.output || r.outputTokens || 0);
      var rCached = Number(r.cached || r.cachedTokens || 0);
      var cacheTitle = rCached.toLocaleString() + ' / ' + rIn.toLocaleString() + ' tokens';
      return (
        '<tr>' +
        '<td style="white-space:nowrap;font-size:12px">' + esc(fmtTime(r.createdAtMs || r.atMs)) + '</td>' +
        '<td class="mono" style="font-size:12px">' + esc(r.agentId || '-') + '</td>' +
        '<td style="white-space:nowrap;font-size:12px"><span class="badge">' + esc(adminKindLabel(r.kind)) + '</span>' + (r.subagentId ? '<div class="mono" style="font-size:10px;color:var(--text-muted);margin-top:2px">' + esc(String(r.subagentId).slice(0, 12)) + '</div>' : '') + '</td>' +
        '<td class="mono" style="font-size:12px">' + esc(r.model || '-') + '</td>' +
        '<td style="font-size:12px">' + esc(r.providerId || '-') + '</td>' +
        '<td class="mono" title="' + esc(rIn.toLocaleString() + ' tokens') + '">' + esc(fmtTokenShort(rIn)) + '</td>' +
        '<td class="mono" title="' + esc(rOut.toLocaleString() + ' tokens') + '">' + esc(fmtTokenShort(rOut)) + '</td>' +
        '<td class="mono" title="' + esc(cacheTitle) + '">' + esc(fmtCacheHit(r.cacheHitRate, rCached, rIn)) + '</td>' +
        '<td class="mono" style="font-size:12px">' + esc(fmtCostUsd(r.cost)) + '</td>' +
        '<td class="mono" style="white-space:nowrap">' + esc(fmtTtft(r.ttftMs)) + '</td>' +
        '<td class="mono" style="white-space:nowrap">' + esc(fmtSpeedTps(r)) + '</td>' +
        '<td class="mono" style="white-space:nowrap">' + esc(fmtDurationMs(r.durationMs)) + '</td>' +
        '<td>' + okBadge + '</td>' +
        '</tr>'
      );
    }).join('');

    var hasPrev = offset > 0;
    var hasNext = offset + limit < totalRows;
    var pageNum = Math.floor(offset / limit) + 1;
    var pageMax = Math.max(1, Math.ceil(totalRows / limit));

    return (
      '<section data-page="usage">' +
      '<div class="page-header">' +
      '<div><h1 class="page-title">' + esc(t('用量报表', 'Usage & Analytics')) + '</h1><p class="page-sub">' + esc(t('按时间、Bot、模型、服务商与状态分析 Token 消耗和延迟', 'Inspect token consumption and latency by range, Bot, model, provider and status')) + '</p></div>' +
      '<div class="row" style="gap:8px">' +
      '<a class="btn btn-secondary btn-sm" href="' + esc(csvUrl) + '" download="usage-export.csv" id="usageExportCsvBtn">' + esc(t('导出 CSV', 'Export CSV')) + '</a>' +
      '<button type="button" class="btn btn-secondary btn-sm" id="usageRefreshBtn">' + esc(t('刷新', 'Refresh')) + '</button>' +
      '</div>' +
      '</div>' +

      '<div class="card" style="margin-bottom:14px">' +
      '<div class="row usage-filter-bar" style="gap:10px;justify-content:space-between">' +
      '<div class="row" style="gap:6px">' + rangePills + '</div>' +
      '<div class="row usage-filter-controls" style="gap:8px;flex:1;justify-content:flex-end">' +
      '<select class="select" id="usageFilterBot" style="max-width:160px"><option value="">' + esc(t('全部 Bot', 'All Bots')) + '</option>' +
      botOpts.map(function (b) { return '<option value="' + esc(b.id) + '"' + (f.agentId === b.id ? ' selected' : '') + '>' + esc(b.label) + '</option>'; }).join('') +
      '</select>' +
      '<select class="select" id="usageFilterModel" style="max-width:170px"><option value="">' + esc(t('全部模型', 'All Models')) + '</option>' +
      Object.keys(modelSet).map(function (m) { return '<option value="' + esc(m) + '"' + (f.model === m ? ' selected' : '') + '>' + esc(m) + '</option>'; }).join('') +
      '</select>' +
      '<select class="select" id="usageFilterProvider" style="max-width:160px"><option value="">' + esc(t('全部服务商', 'All Providers')) + '</option>' +
      Object.keys(provSet).map(function (pid) { return '<option value="' + esc(pid) + '"' + (f.providerId === pid ? ' selected' : '') + '>' + esc(typeof provSet[pid] === 'string' ? provSet[pid] : pid) + '</option>'; }).join('') +
      '</select>' +
      '<select class="select" id="usageFilterKind" style="max-width:140px"><option value="">' + esc(t('全部场景', 'All Scenes')) + '</option>' +
      Object.keys(kindSet).map(function (k) { return '<option value="' + esc(k) + '"' + (f.kind === k ? ' selected' : '') + '>' + esc(adminKindLabel(k)) + '</option>'; }).join('') +
      '</select>' +
      '<select class="select" id="usageFilterStatus" style="max-width:128px">' +
      '<option value=""' + (!f.status ? ' selected' : '') + '>' + esc(t('全部状态', 'All Status')) + '</option>' +
      '<option value="ok"' + (f.status === 'ok' ? ' selected' : '') + '>' + esc(t('成功', 'OK')) + '</option>' +
      '<option value="error"' + (f.status === 'error' ? ' selected' : '') + '>' + esc(t('失败', 'Error')) + '</option>' +
      '</select>' +
      '<button type="button" class="btn btn-ghost btn-sm" id="usageResetFiltersBtn">' + esc(t('重置', 'Reset')) + '</button>' +
      '</div>' +
      '</div>' +
      '</div>' +

      '<div class="kpi-grid-5">' +
      '<div class="kpi-card"><div class="kpi-label">' + esc(t('总 Token', 'Total Tokens')) + '</div><div class="kpi-value">' + esc(fmtTokens(totalTokens)) + '</div></div>' +
      '<div class="kpi-card"><div class="kpi-label">' + esc(t('预估费用', 'Est. Cost')) + '</div><div class="kpi-value">' + esc(fmtCostUsd(totalCost)) + '</div><div style="font-size:11px;color:var(--text-muted);margin-top:2px">' + esc(costSub) + '</div></div>' +
      '<div class="kpi-card"><div class="kpi-label">' + esc(t('请求次数', 'Requests')) + '</div><div class="kpi-value">' + esc(String(reqCount)) + '</div></div>' +
      '<div class="kpi-card"><div class="kpi-label">' + esc(t('缓存命中率', 'Cache Hit Rate')) + '</div><div class="kpi-value">' + esc(String(cacheRate)) + '%</div></div>' +
      '<div class="kpi-card"><div class="kpi-label">' + esc(t('平均耗时', 'Avg Latency')) + '</div><div class="kpi-value">' + esc(fmtDurationMs(avgDur)) + '</div></div>' +
      '</div>' +

      roleCardsHtml +

      '<div class="grid-2" style="margin-bottom:14px">' +
      '<div class="card"><div style="font-size:13.5px;font-weight:600;margin-bottom:10px">' + esc(t('Token 消耗趋势', 'Token Usage Trend')) + '</div>' + renderStackedBarChart(chartObj) + '</div>' +
      '<div class="card"><div style="font-size:13.5px;font-weight:600;margin-bottom:10px">' + esc(t('模型占比分布', 'Model Share')) + '</div>' + renderModelShareBars(byModel) + '</div>' +
      '</div>' +

      '<div class="card-flush">' +
      '<div class="row" style="padding:12px 16px;border-bottom:1px solid var(--border-subtle);justify-content:space-between">' +
      '<strong style="font-size:13.5px">' + esc(t('调用明细', 'Usage Details')) + ' <span class="badge">' + esc(String(totalRows)) + '</span></strong>' +
      '<div class="row" style="gap:6px">' +
      '<button type="button" class="btn btn-secondary btn-xs" id="usagePrevBtn"' + (hasPrev ? '' : ' disabled') + '>' + esc(t('上一页', 'Prev')) + '</button>' +
      '<span style="font-size:12px;color:var(--text-secondary)">' + pageNum + ' / ' + pageMax + '</span>' +
      '<button type="button" class="btn btn-secondary btn-xs" id="usageNextBtn"' + (hasNext ? '' : ' disabled') + '>' + esc(t('下一页', 'Next')) + '</button>' +
      '</div>' +
      '</div>' +
      '<div class="table-wrap"><table><thead><tr>' +
      '<th>' + esc(t('时间', 'Time')) + '</th><th>Bot</th><th>' + esc(t('场景', 'Scene')) + '</th><th>' + esc(t('模型', 'Model')) + '</th><th>' + esc(t('服务商', 'Provider')) + '</th>' +
      '<th>Input</th><th>Output</th><th>' + esc(t('缓存命中率', 'Cache Hit')) + '</th><th>' + esc(t('费用', 'Cost')) + '</th><th>' + esc(t('首字延迟', 'TTFT')) + '</th><th>' + esc(t('Token 速度', 'Speed')) + '</th><th>' + esc(t('耗时', 'Latency')) + '</th><th>' + esc(t('状态', 'Status')) + '</th>' +
      '</tr></thead><tbody>' +
      (rowsHtml || '<tr><td colspan="13" style="color:var(--text-muted);text-align:center;padding:24px">' + esc(t('当前筛选条件下暂无用量记录', 'No usage records for the current filter')) + '</td></tr>') +
      '</tbody></table></div>' +
      '</div>' +
      '</section>'
    );
  }

  function bindUsageEvents() {
    ensureUsageState();
    var rBtns = document.querySelectorAll('[data-usage-range]');
    for (var i = 0; i < rBtns.length; i++) {
      rBtns[i].onclick = function () {
        state.usageRange = this.getAttribute('data-usage-range') || '7d';
        state.usageOffset = 0;
        if (typeof render === 'function') render();
        if (typeof loadPageData === 'function') loadPageData('usage');
      };
    }
    var bindFilter = function (id, key) {
      var el = document.getElementById(id);
      if (el) el.onchange = function () {
        state.usageFilters[key] = this.value;
        state.usageOffset = 0;
        if (typeof loadPageData === 'function') loadPageData('usage');
      };
    };
    bindFilter('usageFilterBot', 'agentId');
    bindFilter('usageFilterModel', 'model');
    bindFilter('usageFilterProvider', 'providerId');
    bindFilter('usageFilterKind', 'kind');
    bindFilter('usageFilterStatus', 'status');

    var roleBtns = document.querySelectorAll('[data-usage-role]');
    for (var ri = 0; ri < roleBtns.length; ri++) {
      roleBtns[ri].onclick = function () {
        var rKey = this.getAttribute('data-usage-role') || '';
        state.usageFilters.role = state.usageFilters.role === rKey ? '' : rKey;
        state.usageOffset = 0;
        if (typeof render === 'function') render();
        if (typeof loadPageData === 'function') loadPageData('usage');
      };
    }

    var resetBtn = document.getElementById('usageResetFiltersBtn');
    if (resetBtn) resetBtn.onclick = function () {
      state.usageFilters = { agentId: '', model: '', providerId: '', kind: '', role: '', status: '' };
      state.usageOffset = 0;
      if (typeof render === 'function') render();
      if (typeof loadPageData === 'function') loadPageData('usage');
    };
    var refBtn = document.getElementById('usageRefreshBtn');
    if (refBtn) refBtn.onclick = function () {
      if (typeof loadPageData === 'function') loadPageData('usage');
    };
    var prevBtn = document.getElementById('usagePrevBtn');
    if (prevBtn) prevBtn.onclick = function () {
      state.usageOffset = Math.max(0, Number(state.usageOffset || 0) - Number(state.usageLimit || 25));
      if (typeof loadPageData === 'function') loadPageData('usage');
    };
    var nextBtn = document.getElementById('usageNextBtn');
    if (nextBtn) nextBtn.onclick = function () {
      state.usageOffset = Number(state.usageOffset || 0) + Number(state.usageLimit || 25);
      if (typeof loadPageData === 'function') loadPageData('usage');
    };
  }

  /* ========================== 3. TASKS & PROACTIVE PAGE ========================== */
  async function loadTasks() {
    if (!state.tasksSubTab) state.tasksSubTab = 'board';
    if (state.tasksSubTab === 'proactive') {
      var pRes = await Promise.all([
        api('/proactive/settings').catch(function () { return null; }),
        api('/proactive/history').catch(function () { return { items: [] }; })
      ]);
      state.proactiveSettings = (pRes[0] && (pRes[0].settings || pRes[0].defaults || pRes[0].config || pRes[0])) || {
        enabled: false,
        quietHours: { enabled: true, start: '23:00', end: '08:00' },
        minIntervalMinutes: 60,
        maxDailyPerBot: 5
      };
      state.proactiveHistory = (pRes[1] && (pRes[1].items || pRes[1].history || pRes[1].entries)) || [];
      return;
    }
    var board = await api('/tasks/overview').catch(function () { return null; });
    state.tasksOverview = board || { runningBots: [], recentRuns: [], summary: {} };
  }

  function renderTasksPage() {
    var tab = state.tasksSubTab || 'board';
    var subTabsHtml =
      '<div class="subtab-bar">' +
      '<button type="button" class="subtab-btn' + (tab === 'board' ? ' active' : '') + '" data-tasks-tab="board">' + esc(t('任务进度', 'Task Board')) + '</button>' +
      '<button type="button" class="subtab-btn' + (tab === 'proactive' ? ' active' : '') + '" data-tasks-tab="proactive">' + esc(t('主动互动', 'Proactive')) + '</button>' +
      '</div>';

    var bodyHtml = '';
    if (tab === 'proactive') {
      var ps = state.proactiveSettings || {};
      var hist = state.proactiveHistory || [];
      var histRows = hist.map(function (h) {
        return (
          '<tr>' +
          '<td style="white-space:nowrap;font-size:12px">' + esc(fmtTime(h.createdAtMs || h.atMs || h.sentAtMs)) + '</td>' +
          '<td class="mono" style="font-size:12px">' + esc(h.agentId || h.botId || '-') + '</td>' +
          '<td>' + esc(h.reason || h.trigger || '-') + '</td>' +
          '<td style="max-width:280px;overflow:hidden;text-overflow:ellipsis">' + esc(h.message || h.preview || '-') + '</td>' +
          '<td><span class="badge' + (h.status === 'sent' || h.status === 'ok' ? ' badge-success' : '') + '">' + esc(h.status || 'sent') + '</span></td>' +
          '</tr>'
        );
      }).join('');
      bodyHtml =
        '<form id="proactiveSettingsForm" class="card" style="margin-bottom:14px">' +
        '<div class="row" style="justify-content:space-between;margin-bottom:14px">' +
        '<div><strong>' + esc(t('主动互动默认策略', 'Proactive Outreach Defaults')) + '</strong><div style="font-size:12px;color:var(--text-muted)">' + esc(t('控制 Bot 主动发起提醒或跟进的频率与免打扰时段', 'Control frequency limits and quiet hours for Bot-initiated check-ins')) + '</div></div>' +
        '<div class="row" style="gap:10px">' + switchHtml('proactiveEnabled', Boolean(ps.enabled)) + '<button type="submit" class="btn btn-sm">' + esc(t('保存设置', 'Save Settings')) + '</button></div>' +
        '</div>' +
        '<div class="grid-2">' +
        '<div class="field-group"><label class="field-label">' + esc(t('免打扰开始时间', 'Quiet Hours Start')) + '</label><input class="input mono" id="proQuietStart" value="' + esc((ps.quietHours && ps.quietHours.start) || ps.quietHoursStart || '23:00') + '" placeholder="23:00" /></div>' +
        '<div class="field-group"><label class="field-label">' + esc(t('免打扰结束时间', 'Quiet Hours End')) + '</label><input class="input mono" id="proQuietEnd" value="' + esc((ps.quietHours && ps.quietHours.end) || ps.quietHoursEnd || '08:00') + '" placeholder="08:00" /></div>' +
        '<div class="field-group"><label class="field-label">' + esc(t('冷却间隔 (分钟)', 'Cooldown (Minutes)')) + '</label><input class="input" id="proCooldownMin" type="number" min="1" max="1440" value="' + esc(String(ps.minIntervalMinutes != null ? ps.minIntervalMinutes : (ps.cooldownMinutes != null ? ps.cooldownMinutes : 60))) + '" /></div>' +
        '<div class="field-group"><label class="field-label">' + esc(t('单日最大主动次数', 'Max Per Day')) + '</label><input class="input" id="proMaxPerDay" type="number" min="0" max="50" value="' + esc(String(ps.maxDailyPerBot != null ? ps.maxDailyPerBot : (ps.maxPerDay != null ? ps.maxPerDay : 5))) + '" /></div>' +
        '</div>' +
        '<div class="field-group" style="margin-bottom:0;max-width:260px"><label class="field-label">' + esc(t('默认投递通道', 'Default Channel')) + '</label>' +
        '<select class="select" id="proDefaultChannel">' +
        ['web', 'desktop', 'mobile', 'webhook'].map(function (ch) {
          return '<option value="' + ch + '"' + ((ps.defaultChannel || 'web') === ch ? ' selected' : '') + '>' + ch + '</option>';
        }).join('') +
        '</select></div>' +
        '</form>' +
        '<div class="card-flush">' +
        '<div style="padding:12px 16px;border-bottom:1px solid var(--border-subtle)"><strong style="font-size:13.5px">' + esc(t('主动互动历史', 'Proactive History')) + '</strong></div>' +
        '<div class="table-wrap"><table><thead><tr>' +
        '<th>' + esc(t('时间', 'Time')) + '</th><th>Bot</th><th>' + esc(t('触发原因', 'Trigger')) + '</th><th>' + esc(t('内容摘要', 'Preview')) + '</th><th>' + esc(t('状态', 'Status')) + '</th>' +
        '</tr></thead><tbody>' +
        (histRows || '<tr><td colspan="5" style="color:var(--text-muted);text-align:center;padding:22px">' + esc(t('暂无主动互动记录', 'No proactive outreach history yet')) + '</td></tr>') +
        '</tbody></table></div>' +
        '</div>';
    } else {
      var board = state.tasksOverview || {};
      var botsList = Array.isArray(board.bots) ? board.bots : [];
      var running = board.runningBots || board.activeRuns || botsList.filter(function (b) { return Boolean(b && b.isRunning); });
      var recent = board.recentRuns || board.runs || board.items || (board.proactive && Array.isArray(board.proactive.history) ? board.proactive.history : []);
      var sum = board.summary || {
        runningCount: board.runningCount != null ? board.runningCount : running.length,
        todayRuns: recent.length
      };

      var runningHtml = running.map(function (b) {
        return (
          '<div class="list-row">' +
          '<div class="row" style="gap:10px;min-width:0;flex:1">' +
          RokBotSvg.botAvatar(b.avatarStyle || 'orb', b.avatarColor || 'blue', 34) +
          '<div style="min-width:0">' +
          '<div class="row" style="gap:6px"><strong>' + esc(b.name || b.agentId || b.id) + '</strong><span class="badge badge-success">' + esc(t('执行中', 'Running')) + '</span></div>' +
          '<div style="font-size:12px;color:var(--text-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(b.currentTask || b.title || b.statusText || t('正在处理请求...', 'Processing request...')) + '</div>' +
          '</div>' +
          '</div>' +
          '<span class="mono" style="font-size:12px;color:var(--text-muted)">' + esc(b.elapsedMs ? fmtDurationMs(b.elapsedMs) : (b.startedAtMs ? fmtTime(b.startedAtMs) : '')) + '</span>' +
          '</div>'
        );
      }).join('');

      var recentRows = recent.map(function (r) {
        var st = String(r.status || 'completed').toLowerCase();
        var badgeCls = (st === 'ok' || st === 'completed' || st === 'success') ? 'badge-success' : ((st === 'failed' || st === 'error') ? 'badge-danger' : 'badge-info');
        return (
          '<tr>' +
          '<td style="white-space:nowrap;font-size:12px">' + esc(fmtTime(r.startedAtMs || r.createdAtMs || r.atMs)) + '</td>' +
          '<td class="mono" style="font-size:12px">' + esc(r.agentName || r.agentId || '-') + '</td>' +
          '<td style="max-width:280px;overflow:hidden;text-overflow:ellipsis">' + esc(r.title || r.summary || r.promptPreview || '-') + '</td>' +
          '<td>' + esc(fmtDurationMs(r.durationMs)) + '</td>' +
          '<td><span class="badge ' + badgeCls + '">' + esc(r.status || '-') + '</span></td>' +
          '</tr>'
        );
      }).join('');

      bodyHtml =
        '<div class="kpi-grid-4" style="margin-bottom:14px">' +
        '<div class="kpi-card"><div class="kpi-label">' + esc(t('运行中 Bot', 'Running Bots')) + '</div><div class="kpi-value">' + esc(String(sum.runningCount != null ? sum.runningCount : running.length)) + '</div></div>' +
        '<div class="kpi-card"><div class="kpi-label">' + esc(t('今日运行次数', 'Runs Today')) + '</div><div class="kpi-value">' + esc(String(sum.todayRuns != null ? sum.todayRuns : recent.length)) + '</div></div>' +
        '<div class="kpi-card"><div class="kpi-label">' + esc(t('成功率', 'Success Rate')) + '</div><div class="kpi-value">' + esc(sum.successRate != null ? (Math.round(Number(sum.successRate) * (Number(sum.successRate) <= 1 ? 100 : 1)) + '%') : '-') + '</div></div>' +
        '<div class="kpi-card"><div class="kpi-label">' + esc(t('定时任务数', 'Automations')) + '</div><div class="kpi-value">' + esc(String(sum.automationsCount != null ? sum.automationsCount : 0)) + '</div></div>' +
        '</div>' +
        '<div class="card-flush" style="margin-bottom:14px">' +
        '<div style="padding:12px 16px;border-bottom:1px solid var(--border-subtle)"><strong style="font-size:13.5px">' + esc(t('实时运行中', 'Live Running Bots')) + '</strong></div>' +
        (runningHtml || '<div class="list-row" style="color:var(--text-muted)">' + esc(t('当前没有正在运行的 Bot', 'No Bots are currently running')) + '</div>') +
        '</div>' +
        '<div class="card-flush">' +
        '<div style="padding:12px 16px;border-bottom:1px solid var(--border-subtle)"><strong style="font-size:13.5px">' + esc(t('近期执行记录', 'Recent Runs')) + '</strong></div>' +
        '<div class="table-wrap"><table><thead><tr>' +
        '<th>' + esc(t('时间', 'Time')) + '</th><th>Bot</th><th>' + esc(t('任务摘要', 'Summary')) + '</th><th>' + esc(t('耗时', 'Duration')) + '</th><th>' + esc(t('状态', 'Status')) + '</th>' +
        '</tr></thead><tbody>' +
        (recentRows || '<tr><td colspan="5" style="color:var(--text-muted);text-align:center;padding:22px">' + esc(t('暂无近期任务记录', 'No recent runs recorded')) + '</td></tr>') +
        '</tbody></table></div>' +
        '</div>';
    }

    return (
      '<section data-page="tasks">' +
      '<div class="page-header">' +
      '<div><h1 class="page-title">' + esc(t('任务与主动互动', 'Tasks & Proactive')) + '</h1><p class="page-sub">' + esc(t('实时监控 Bot 执行状态，配置主动提醒与查看互动历史', 'Monitor live Bot executions, configure proactive check-ins & inspect history')) + '</p></div>' +
      '<button type="button" class="btn btn-secondary btn-sm" id="tasksRefreshBtn">' + esc(t('刷新', 'Refresh')) + '</button>' +
      '</div>' +
      subTabsHtml +
      bodyHtml +
      '</section>'
    );
  }

  function bindTasksEvents() {
    var tabBtns = document.querySelectorAll('[data-tasks-tab]');
    for (var i = 0; i < tabBtns.length; i++) {
      tabBtns[i].onclick = function () {
        state.tasksSubTab = this.getAttribute('data-tasks-tab') || 'board';
        if (typeof loadPageData === 'function') loadPageData('tasks');
      };
    }
    var refBtn = document.getElementById('tasksRefreshBtn');
    if (refBtn) refBtn.onclick = function () {
      if (typeof loadPageData === 'function') loadPageData('tasks');
    };
    var form = document.getElementById('proactiveSettingsForm');
    if (form) form.onsubmit = async function (e) {
      e.preventDefault();
      var payload = {
        enabled: Boolean(document.getElementById('proactiveEnabled').checked),
        quietHours: {
          enabled: true,
          start: document.getElementById('proQuietStart').value.trim(),
          end: document.getElementById('proQuietEnd').value.trim()
        },
        minIntervalMinutes: Number(document.getElementById('proCooldownMin').value || 60),
        maxDailyPerBot: Number(document.getElementById('proMaxPerDay').value || 5),
        defaultChannel: document.getElementById('proDefaultChannel').value
      };
      try {
        var res = await api('/proactive/settings', { method: 'PUT', body: JSON.stringify(payload) });
        state.proactiveSettings = (res && (res.settings || res.config || res)) || payload;
        toast(t('主动互动设置已保存', 'Proactive settings saved'), 'success');
        render();
      } catch (err) { toast(err.message, 'danger'); }
    };
  }

  /* ========================== 4. BOTS & PERMISSIONS PAGE ========================== */
  var CUA_PERM_TOOLS = [
    'computer_observe',
    'computer_zoom',
    'computer_act',
    'computer_window',
    'computer_displays',
    'computer_permissions',
    'local_exec'
  ];

  async function loadBots() {
    var res = await Promise.all([
      api('/agents').catch(function () { return { agents: [] }; }),
      api('/model').catch(function () { return null; }),
      api('/connectors').catch(function () { return { connectors: [] }; }),
      api('/webhooks').catch(function () { return { webhooks: [] }; }),
      api('/boxes').catch(function () { return null; })
    ]);
    state.bots = res[0].agents || [];
    if (res[1]) state.modelResp = res[1];
    state.connectors = res[2].connectors || res[2].items || [];
    state.webhooks = res[3].webhooks || [];
    if (res[4]) state.boxRegistry = res[4];
    if (!state.selectedBotId && state.bots.length > 0) {
      state.selectedBotId = state.bots[0].id;
    }
    var permsEntries = await Promise.all(
      state.bots.map(function (b) {
        return api('/agents/' + encodeURIComponent(b.id) + '/tool-permissions')
          .then(function (p) { return [b.id, p]; })
          .catch(function () { return [b.id, { agentId: b.id, defaultLevel: 'ask', tools: {}, connectors: {} }]; });
      })
    );
    var map = {};
    permsEntries.forEach(function (pair) { map[pair[0]] = pair[1]; });
    state.botPermissionsById = map;
  }

  function renderBotsPage() {
    var bots = state.bots || [];
    var modelCfg = (state.modelResp && state.modelResp.config) || {};
    var profiles = modelCfg.profiles || [];
    var botRoutes = modelCfg.botRoutes || {};

    var profileSelectOptions = function (selectedProfileId) {
      var opts = '<option value=""' + (!selectedProfileId ? ' selected' : '') + '>' + esc(t('沿用默认路由', 'Follow Default Route')) + '</option>';
      opts += profiles.map(function (p) {
        return '<option value="' + esc(p.id) + '"' + (selectedProfileId === p.id ? ' selected' : '') + '>' + esc((p.name || p.model || p.id) + (p.model && p.name !== p.model ? (' (' + p.model + ')') : '')) + '</option>';
      }).join('');
      return opts;
    };

    var selected = bots.find(function (b) { return b.id === state.selectedBotId; }) || bots[0] || null;
    var selectedPerms = selected
      ? (state.botPermissionsById[selected.id] || { agentId: selected.id, defaultLevel: 'ask', tools: {}, connectors: {} })
      : null;

    var botRows = bots.map(function (b) {
      var perms = state.botPermissionsById[b.id] || { defaultLevel: 'ask', tools: {}, connectors: {} };
      var customRoute = botRoutes[b.id] || null;
      var curProfileId = (customRoute && customRoute.profileId) || '';
      var isSel = selected && selected.id === b.id;
      var lvlBadge = perms.defaultLevel === 'allow'
        ? '<span class="badge badge-success">allow</span>'
        : (perms.defaultLevel === 'deny' ? '<span class="badge badge-danger">deny</span>' : '<span class="badge badge-info">ask</span>');
      var reg = state.boxRegistry || { boxes: [], bindings: {} };
      var regBoxes = reg.boxes || [];
      var botBindings = reg.bindings || {};
      var curBoxVal = botBindings[b.id] || 'default';
      var boxOptsHtml =
        '<option value="default"' + (curBoxVal === 'default' ? ' selected' : '') + '>' + esc(t('跟随默认 / 用户 Box', 'Follow Default / User')) + '</option>' +
        regBoxes.map(function (bx) {
          var kLabel = bx.kind === 'local' ? t('本机', 'Local') : (bx.kind === 'instabox' ? 'Instabox' : t('远程', 'Remote'));
          return '<option value="' + esc(bx.id) + '"' + (curBoxVal === bx.id ? ' selected' : '') + '>' + esc(bx.name + ' · ' + kLabel) + '</option>';
        }).join('') +
        '<option value="host"' + (curBoxVal === 'host' ? ' selected' : '') + '>' + esc(t('宿主机直跑', 'Host Direct')) + '</option>' +
        '<option value="none"' + (curBoxVal === 'none' ? ' selected' : '') + '>' + esc(t('不使用 Box', 'No Box')) + '</option>';
      return (
        '<tr style="' + (isSel ? 'background:var(--bg-surface-2)' : '') + '">' +
        '<td><div class="row" style="gap:10px;flex-wrap:nowrap">' +
        RokBotSvg.botAvatar(b.avatarStyle || 'orb', b.avatarColor || 'blue', 34) +
        '<div><strong>' + esc(b.name || b.id) + '</strong><div style="font-size:11.5px;color:var(--text-muted)" class="mono">' + esc(b.id) + '</div></div>' +
        '</div></td>' +
        '<td>' + (b.isGroup ? '<span class="badge badge-info">' + esc(t('群聊', 'Group')) + '</span>' : '<span class="badge">Bot</span>') + '</td>' +
        '<td style="min-width:220px">' + renderModelPickerTriggerHtml({
          selectedProfileId: curProfileId,
          allowInherit: true,
          triggerDataAttr: 'data-bot-route-picker',
          triggerDataVal: b.id,
          dataAttr: 'data-bot-route-select',
          dataVal: b.id
        }) + '</td>' +
        '<td style="min-width:170px"><select class="select" style="padding:6px 10px;font-size:12.5px" data-bots-page-box-select="' + esc(b.id) + '">' + boxOptsHtml + '</select></td>' +
        '<td>' + lvlBadge + '</td>' +
        '<td><button type="button" class="btn btn-secondary btn-xs" data-select-bot="' + esc(b.id) + '">' + esc(t('权限', 'Policy')) + '</button></td>' +
        '</tr>'
      );
    }).join('');

    var permEditorHtml = '';
    if (selected && selectedPerms) {
      var connList = [{ id: 'computer', name: t('内置电脑控制 (Native CUA)', 'Native Computer Control (CUA)') }].concat(
        (state.connectors || []).filter(function (c) { return c.id !== 'cua-driver' && c.id !== 'computer'; }).map(function (c) { return { id: c.id, name: c.name || c.id }; })
      );
      var connRows = connList.map(function (c) {
        var cur = (selectedPerms.connectors && selectedPerms.connectors[c.id]) || '';
        return (
          '<div class="row" style="justify-content:space-between;padding:6px 0;border-bottom:1px solid var(--border-subtle)">' +
          '<span style="font-size:13px">' + esc(c.name) + ' <span class="mono" style="font-size:11px;color:var(--text-muted)">(' + esc(c.id) + ')</span></span>' +
          '<select class="select" style="width:140px" data-bot-conn-perm="' + esc(c.id) + '">' +
          '<option value=""' + (!cur ? ' selected' : '') + '>' + esc(t('继承默认', 'Inherit')) + '</option>' +
          '<option value="allow"' + (cur === 'allow' ? ' selected' : '') + '>allow</option>' +
          '<option value="ask"' + (cur === 'ask' ? ' selected' : '') + '>ask</option>' +
          '<option value="deny"' + (cur === 'deny' ? ' selected' : '') + '>deny</option>' +
          '</select>' +
          '</div>'
        );
      }).join('');

      var toolNames = CUA_PERM_TOOLS.slice();
      Object.keys(selectedPerms.tools || {}).forEach(function (tk) {
        if (toolNames.indexOf(tk) < 0) toolNames.push(tk);
      });
      var toolRows = toolNames.map(function (tn) {
        var cur = (selectedPerms.tools && selectedPerms.tools[tn]) || '';
        return (
          '<div class="row" style="justify-content:space-between;padding:5px 0;border-bottom:1px solid var(--border-subtle)">' +
          '<span class="mono" style="font-size:12.5px">' + esc(tn) + '</span>' +
          '<select class="select" style="width:140px" data-bot-tool-perm="' + esc(tn) + '">' +
          '<option value=""' + (!cur ? ' selected' : '') + '>' + esc(t('继承默认', 'Inherit')) + '</option>' +
          '<option value="allow"' + (cur === 'allow' ? ' selected' : '') + '>allow</option>' +
          '<option value="ask"' + (cur === 'ask' ? ' selected' : '') + '>ask</option>' +
          '<option value="deny"' + (cur === 'deny' ? ' selected' : '') + '>deny</option>' +
          '</select>' +
          '</div>'
        );
      }).join('');

      var botWebhooks = (state.webhooks || []).filter(function (w) {
        return (w.agent_id || w.agentId) === selected.id;
      });
      var botWhRows = botWebhooks.map(function (w) {
        return (
          '<tr>' +
          '<td><strong>' + esc(w.name) + '</strong></td>' +
          '<td class="mono" style="max-width:220px;overflow:hidden;text-overflow:ellipsis">' + esc(w.target_url || w.targetUrl || '') + '</td>' +
          '<td>' + switchHtml('', Boolean(w.enabled), 'data-toggle-wh="' + esc(w.id) + '"') + '</td>' +
          '<td>' + esc(w.last_status || '-') + '</td>' +
          '<td class="row" style="gap:6px">' +
          '<button type="button" class="btn btn-secondary btn-sm" data-test-wh="' + esc(w.id) + '">' + esc(t('测试', 'Test')) + '</button>' +
          '<button type="button" class="btn btn-secondary btn-sm" data-logs-wh="' + esc(w.id) + '">' + esc(t('日志', 'Logs')) + '</button>' +
          '<button type="button" class="btn btn-danger btn-sm" data-del-wh="' + esc(w.id) + '">' + esc(t('删除', 'Delete')) + '</button>' +
          '</td>' +
          '</tr>'
        );
      }).join('');

      var botWebhooksHtml = (
        '<div class="card" style="margin-top:16px" id="botWebhooksCard">' +
        '<div class="row" style="justify-content:space-between;margin-bottom:10px">' +
        '<div><strong style="font-size:15px">' + esc(selected.name || selected.id) + ' · ' + esc(t('任务 Webhooks', 'Per-Bot Task Webhooks')) + '</strong>' +
        '<div style="font-size:12px;color:var(--text-secondary)">' + esc(t('仅绑定当前 Bot 的入站/出站任务触发器', 'Scoped inbound & outbound task triggers for this Bot only')) + '</div></div>' +
        '</div>' +
        '<form id="newBotWebhookForm" data-bot-webhook-agent="' + esc(selected.id) + '" class="row ops-inline-form" style="margin-bottom:12px">' +
        '<input class="input" id="botWhName" style="width:180px" placeholder="' + esc(t('Webhook 名称', 'Webhook name')) + '" required />' +
        '<input class="input" id="botWhUrl" style="flex:1;min-width:220px" placeholder="https://example.com/hooks/rokbot (' + esc(t('可选，留空为入站触发', 'optional for inbound-only')) + ')" />' +
        '<button type="submit" class="btn btn-sm">' + esc(t('添加 Webhook', 'Add')) + '</button>' +
        '</form>' +
        '<div class="table-wrap"><table><thead><tr><th>' + esc(t('名称', 'Name')) + '</th><th>Target URL</th><th>' + esc(t('启用', 'Enabled')) + '</th><th>' + esc(t('状态', 'Status')) + '</th><th></th></tr></thead><tbody>' +
        (botWhRows || '<tr><td colspan="5" style="color:var(--text-muted)">' + esc(t('该 Bot 暂无任务 Webhook', 'No webhooks for this Bot')) + '</td></tr>') +
        '</tbody></table></div>' +
        '</div>'
      );

      permEditorHtml = (
        '<div class="card" style="margin-top:16px" id="botPermissionsCard">' +
        '<div class="row" style="justify-content:space-between;margin-bottom:12px">' +
        '<div class="row" style="gap:10px">' +
        RokBotSvg.botAvatar(selected.avatarStyle || 'orb', selected.avatarColor || 'blue', 38) +
        '<div><strong style="font-size:15px">' + esc(selected.name || selected.id) + ' · ' + esc(t('工具权限策略', 'Tool Permission Policy')) + '</strong>' +
        '<div style="font-size:12px;color:var(--text-secondary)">' + esc(selected.title || selected.description || selected.id) + '</div></div>' +
        '</div>' +
        '<button type="button" class="btn" id="saveBotPermsBtn" data-save-bot-perms="' + esc(selected.id) + '">' + esc(t('保存权限策略', 'Save Permissions')) + '</button>' +
        '</div>' +
        '<div class="field-group">' +
        '<label class="field-label">' + esc(t('默认工具审批策略', 'Default Tool Permission Level')) + '</label>' +
        '<select class="select" id="botDefaultPermLevel" style="max-width:220px">' +
        '<option value="allow"' + (selectedPerms.defaultLevel === 'allow' ? ' selected' : '') + '>' + esc(t('允许 (allow)', 'Allow (allow)')) + '</option>' +
        '<option value="ask"' + (selectedPerms.defaultLevel === 'ask' ? ' selected' : '') + '>' + esc(t('每次询问 (ask)', 'Ask (ask)')) + '</option>' +
        '<option value="deny"' + (selectedPerms.defaultLevel === 'deny' ? ' selected' : '') + '>' + esc(t('禁止 (deny)', 'Deny (deny)')) + '</option>' +
        '</select>' +
        '</div>' +
        '<div class="grid-2">' +
        '<div><div style="font-weight:600;font-size:13px;margin-bottom:6px">' + esc(t('连接器级权限覆盖', 'Connector Overrides')) + '</div>' + connRows + '</div>' +
        '<div><div style="font-weight:600;font-size:13px;margin-bottom:6px">' + esc(t('工具级权限覆盖 (CUA / 工具)', 'Per-Tool Overrides (CUA / Tools)')) + '</div>' + toolRows + '</div>' +
        '</div>' +
        '</div>' +
        botWebhooksHtml
      );
    }

    return (
      '<section data-page="bots">' +
      '<div class="page-header">' +
      '<div><h1 class="page-title">' + esc(t('Bot 与权限管理', 'Bots & Permissions')) + '</h1><p class="page-sub">' + esc(t('查看主机全部 Bot、内联切换专属模型路由与配置逐 Bot 工具/连接器权限策略', 'Inspect all Bots, switch per-Bot model routes inline & configure tool/connector policies')) + '</p></div>' +
      '<button type="button" class="btn btn-secondary" id="refreshBotsBtn">' + esc(t('刷新列表', 'Refresh')) + '</button>' +
      '</div>' +
      '<div class="card-flush table-wrap"><table><thead><tr><th>Bot</th><th>' + esc(t('类型', 'Type')) + '</th><th>' + esc(t('模型路由', 'Model Route')) + '</th><th>' + esc(t('执行 Box', 'Execution Box')) + '</th><th>' + esc(t('默认权限', 'Default Policy')) + '</th><th></th></tr></thead><tbody>' +
      (botRows || '<tr><td colspan="6" style="color:var(--text-muted)">' + esc(t('暂无 Bot', 'No bots found')) + '</td></tr>') +
      '</tbody></table></div>' +
      permEditorHtml +
      '</section>'
    );
  }

  function bindBotsEvents() {
    var refBtn = document.getElementById('refreshBotsBtn');
    if (refBtn) refBtn.onclick = function () { if (typeof loadPageData === 'function') loadPageData('bots'); };

    var selBtns = document.querySelectorAll('[data-select-bot]');
    for (var i = 0; i < selBtns.length; i++) {
      selBtns[i].onclick = function () {
        state.selectedBotId = this.getAttribute('data-select-bot');
        render();
      };
    }

    var routePickers = document.querySelectorAll('[data-bot-route-picker]');
    for (var rs = 0; rs < routePickers.length; rs++) {
      routePickers[rs].onclick = function () {
        var btnEl = this;
        var botId = btnEl.getAttribute('data-bot-route-picker');
        openModelPickerPopover(btnEl, {
          allowInherit: true,
          onSelect: async function (nextProfileId) {
            if (!state.modelResp || !state.modelResp.config) {
              toast(t('模型配置尚未加载', 'Model config not loaded yet'), 'danger');
              return;
            }
            try {
              var cfg = JSON.parse(JSON.stringify(state.modelResp.config));
              cfg.botRoutes = cfg.botRoutes || {};
              if (nextProfileId) {
                var prev = cfg.botRoutes[botId] || {};
                cfg.botRoutes[botId] = {
                  profileId: nextProfileId,
                  effort: prev.effort || 'default',
                  fallbacks: Array.isArray(prev.fallbacks) ? prev.fallbacks : []
                };
              } else {
                delete cfg.botRoutes[botId];
              }
              state.modelResp = await api('/model', { method: 'PUT', body: JSON.stringify(cfg) });
              toast(t('Bot 模型路由已更新', 'Bot model route updated'), 'success');
              render();
            } catch (err) {
              toast(err.message || t('更新路由失败', 'Failed to update route'), 'danger');
              render();
            }
          }
        });
      };
    }

    var botBoxSelects = document.querySelectorAll('[data-bots-page-box-select]');
    for (var bx = 0; bx < botBoxSelects.length; bx++) {
      botBoxSelects[bx].onchange = async function () {
        var sel = this;
        var botId = sel.getAttribute('data-bots-page-box-select');
        var val = sel.value;
        sel.disabled = true;
        try {
          if (val === 'default') {
            await api('/bots/' + encodeURIComponent(botId) + '/box', { method: 'DELETE' });
          } else {
            await api('/bots/' + encodeURIComponent(botId) + '/box', {
              method: 'PUT',
              body: JSON.stringify({ executionBoxId: val })
            });
          }
          state.boxRegistry = await api('/boxes').catch(function () { return state.boxRegistry; });
          toast(t('Bot 执行 Box 已更新', 'Bot execution Box updated'), 'success');
          render();
        } catch (err) {
          toast(err.message || t('更新 Box 失败', 'Failed to update Box'), 'danger');
          render();
        } finally {
          sel.disabled = false;
        }
      };
    }

    var saveBtn = document.getElementById('saveBotPermsBtn');
    if (saveBtn) saveBtn.onclick = async function () {
      var botId = this.getAttribute('data-save-bot-perms');
      var defaultLevel = document.getElementById('botDefaultPermLevel').value;
      var connectors = {};
      var connEls = document.querySelectorAll('[data-bot-conn-perm]');
      for (var c = 0; c < connEls.length; c++) {
        var cid = connEls[c].getAttribute('data-bot-conn-perm');
        connectors[cid] = connEls[c].value || 'inherit';
        if (cid === 'computer') connectors['cua-driver'] = 'inherit';
      }
      var tools = {};
      var toolEls = document.querySelectorAll('[data-bot-tool-perm]');
      for (var k = 0; k < toolEls.length; k++) {
        var tid = toolEls[k].getAttribute('data-bot-tool-perm');
        tools[tid] = toolEls[k].value || 'inherit';
      }
      try {
        var updated = await api('/agents/' + encodeURIComponent(botId) + '/tool-permissions', {
          method: 'PUT',
          body: JSON.stringify({ defaultLevel: defaultLevel, connectors: connectors, tools: tools })
        });
        state.botPermissionsById[botId] = updated;
        toast(t('Bot 工具权限已保存', 'Bot tool permissions saved'), 'success');
        render();
      } catch (e) { toast(e.message, 'danger'); }
    };

    var botWhForm = document.getElementById('newBotWebhookForm');
    if (botWhForm) botWhForm.onsubmit = async function (e) {
      e.preventDefault();
      var agentId = this.getAttribute('data-bot-webhook-agent');
      try {
        var r = await api('/webhooks', {
          method: 'POST',
          body: JSON.stringify({
            agentId: agentId,
            name: document.getElementById('botWhName').value.trim(),
            targetUrl: document.getElementById('botWhUrl').value.trim()
          })
        });
        openModal(
          t('Bot Webhook 已创建', 'Bot Webhook Created'),
          '<p style="font-size:13px">' + esc(t('请妥善保存签名 Secret：', 'Save your signing secret:')) + '</p><div class="otp-display" style="font-size:14px;letter-spacing:0.04em;width:100%;word-break:break-all">' + esc(r.secret) + '</div>'
        );
        await loadBots();
        render();
      } catch (err) { toast(err.message, 'danger'); }
    };

    var togWh = document.querySelectorAll('[data-toggle-wh]');
    for (var tw = 0; tw < togWh.length; tw++) {
      togWh[tw].onchange = async function () {
        var wid = this.getAttribute('data-toggle-wh');
        try {
          await api('/webhooks/' + encodeURIComponent(wid), { method: 'PATCH', body: JSON.stringify({ enabled: this.checked }) });
          toast(this.checked ? t('Webhook 已启用', 'Webhook enabled') : t('Webhook 已停用', 'Webhook disabled'), 'success');
        } catch (e) { toast(e.message, 'danger'); }
      };
    }

    var delWh = document.querySelectorAll('[data-del-wh]');
    for (var dw = 0; dw < delWh.length; dw++) {
      delWh[dw].onclick = function () {
        var wid = this.getAttribute('data-del-wh');
        confirmModal({
          title: t('删除 Webhook', 'Delete Webhook'),
          message: t('确定删除该任务 Webhook 吗？删除后外部回调将立即失效。', 'Delete this task webhook? External triggers will stop working immediately.'),
          confirmLabel: t('删除', 'Delete'),
          cancelLabel: t('取消', 'Cancel'),
          danger: true,
          onConfirm: async function () {
            try {
              await api('/webhooks/' + encodeURIComponent(wid), { method: 'DELETE' });
              toast(t('Webhook 已删除', 'Webhook deleted'), 'success');
              await loadBots();
              render();
            } catch (e) { toast(e.message, 'danger'); }
          }
        });
      };
    }

    var testWh = document.querySelectorAll('[data-test-wh]');
    for (var ti = 0; ti < testWh.length; ti++) {
      testWh[ti].onclick = async function () {
        var wid = this.getAttribute('data-test-wh');
        try {
          var r = await api('/webhooks/' + encodeURIComponent(wid) + '/test', { method: 'POST', body: '{}' });
          toast(t('Webhook 测试投递: ', 'Webhook test: ') + (r.ok ? 'OK' : (r.error || 'Done')), r.ok !== false ? 'success' : 'danger');
        } catch (e) { toast(e.message, 'danger'); }
      };
    }

    var logWh = document.querySelectorAll('[data-logs-wh]');
    for (var li = 0; li < logWh.length; li++) {
      logWh[li].onclick = async function () {
        var wid = this.getAttribute('data-logs-wh');
        try {
          var r = await api('/webhooks/' + encodeURIComponent(wid) + '/logs');
          var logs = r.logs || r.deliveries || [];
          var html = logs.length
            ? '<table><thead><tr><th>Time</th><th>Status</th><th>Latency</th></tr></thead><tbody>' + logs.map(function (l) {
                return '<tr><td>' + esc(fmtTime(l.receivedAtMs || l.createdAtMs)) + '</td><td>' + esc(String(l.statusCode || l.status || '-')) + '</td><td>' + esc(String(l.latencyMs || 0)) + 'ms</td></tr>';
              }).join('') + '</tbody></table>'
            : '<div style="color:var(--text-muted)">' + esc(t('暂无投递日志', 'No delivery logs yet')) + '</div>';
          openModal(t('Webhook 投递日志', 'Webhook Delivery Logs'), html);
        } catch (e) { toast(e.message, 'danger'); }
      };
    }
  }
`;
