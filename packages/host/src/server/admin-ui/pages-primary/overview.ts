export const ADMIN_UI_PRIMARY_OVERVIEW_JS = `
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
      ? '<div class="card ov-checklist-collapsed" style="margin-bottom:14px">' +
        '<button type="button" class="rok-collapse-btn" data-rok-collapse-toggle="ovChecklistCollapsedBody" aria-expanded="false">' +
        '<div class="row" style="gap:8px"><span class="ov-step-dot is-done" aria-hidden="true">&#10003;</span><strong style="font-size:13.5px">' + esc(t('新手引导 · 全部 4 项已完成', 'Onboarding · All 4 steps complete')) + '</strong></div>' +
        '<div class="row" style="gap:8px"><span class="btn btn-secondary btn-xs" role="link" tabindex="0" data-nav-go="diagnostics" data-nav-tab="migrate">' + esc(t('从旧版 Host 迁移', 'Migrate Legacy Host')) + '</span><span class="badge badge-success">4 / 4</span><span class="rok-collapse-chev">' + CHEV_SVG + '</span></div>' +
        '</button>' +
        '<div class="ov-checklist-body hidden" id="ovChecklistCollapsedBody" style="margin-top:10px">' + checklistRowsHtml + '</div>' +
        '</div>'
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
`;
