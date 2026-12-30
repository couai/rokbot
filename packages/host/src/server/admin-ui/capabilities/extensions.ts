export const ADMIN_UI_CAP_EXTENSIONS_JS = `
  /* ========================== 4. CONNECTORS, PLUGINS, SKILLS & AUTOMATIONS ========================== */
  async function loadConnectors() {
    var tasks = [
      api('/connectors').catch(function () { return localApi('/connectors').catch(function () { return { connectors: [] }; }); }),
      api('/connectors/catalog').catch(function () { return localApi('/connectors/catalog').catch(function () { return { catalog: [] }; }); }),
      api('/computers').catch(function () { return api('/boxes').catch(function () { return { computers: [] }; }); }),
      loadPlugins().catch(function () {}),
      loadSkillsAndAutomations().catch(function () {})
    ];
    var res = await Promise.all(tasks);
    state.connectors = res[0].connectors || res[0].items || [];
    var srvCatalog = res[1].catalog || res[1].items || [];
    if (srvCatalog.length > 0) {
      var byId = {};
      BUILTIN_CONNECTOR_CATALOG.forEach(function (c) { byId[c.id] = c; });
      srvCatalog.forEach(function (c) { byId[c.id] = Object.assign({}, byId[c.id] || {}, c); });
      state.connectorCatalog = Object.keys(byId).map(function (k) { return byId[k]; });
    }
    state.computers = res[2].computers || res[2].boxes || [];
    if (typeof res[2].computerControlEnabled === 'boolean') {
      state.computerControlEnabled = res[2].computerControlEnabled;
    } else if (typeof res[2].cuaPluginEnabled === 'boolean') {
      state.computerControlEnabled = res[2].cuaPluginEnabled;
    }
  }

  async function loadPlugins() {
    var res = await Promise.all([
      api('/plugins').catch(function () { return { plugins: [] }; }),
      api('/plugins/marketplace').catch(function () { return { items: [] }; })
    ]);
    state.plugins = (res[0].plugins || []).filter(function (p) { return !isMcpConnectorDuplicate(p.id); });
    state.pluginCatalog = (res[1].items || []).filter(function (p) { return !isMcpConnectorDuplicate(p.id); });
  }

  async function loadSkillsAndAutomations() {
    var res = await Promise.all([
      api('/skills').catch(function () { return { skills: [] }; }),
      api('/automations').catch(function () { return { automations: [] }; }),
      api('/skills/reviews?status=pending').catch(function () { return { reviews: [] }; })
    ]);
    state.skills = res[0].skills || res[0].items || [];
    state.automations = res[1].automations || res[1].items || [];
    state.skillReviews = res[2].reviews || [];
  }

  function renderConnectorsGridHtml() {
    var installedById = {};
    var customInstalled = [];
    (state.connectors || []).forEach(function (c) {
      var key = c.catalogId || c.id;
      installedById[key] = c;
      installedById[c.id] = c;
      var inCatalog = (state.connectorCatalog || []).some(function (cat) { return cat.id === key || cat.id === c.id; });
      if (!inCatalog) customInstalled.push(c);
    });

    var q = (state.connectorSearch || '').trim().toLowerCase();
    var allItems = (state.connectorCatalog || []).concat(customInstalled.map(function (c) {
      return { id: c.id, name: c.name, nameZh: c.name, category: c.category || 'custom', transport: c.kind || 'mcp-http', description: c.url || c.command || 'Custom MCP connector', descriptionZh: c.url || c.command || '自定义 MCP 连接器', tools: c.tools || [] };
    }));

    var filtered = allItems.filter(function (item) {
      if (item.id === 'cua-driver') return false;
      if (state.connectorCategory && state.connectorCategory !== 'all' && (item.category || 'custom') !== state.connectorCategory) return false;
      if (q) {
        var hay = (item.id + ' ' + item.name + ' ' + (item.nameZh || '') + ' ' + (item.description || '')).toLowerCase();
        if (hay.indexOf(q) === -1) return false;
      }
      return true;
    });

    var cardsHtml = filtered.map(function (item) {
      var inst = installedById[item.id];
      var enabled = inst ? Boolean(inst.enabled) : false;
      var disabledTools = (inst && inst.disabledTools) || [];
      var tools = (inst && inst.tools && inst.tools.length > 0) ? inst.tools : (item.tools || []);
      var hasHttpActs = Boolean(inst && inst.config && inst.config.httpActions && Object.keys(inst.config.httpActions).length > 0);
      var isNativeExec = ['feishu', 'telegram', 'github', 'slack', 'notion', 'gitea'].indexOf(item.id) >= 0;
      var hasNoExecutorWarning = Boolean(inst && tools.length > 0 && !hasHttpActs && !isNativeExec && !item.mcpEndpointUrl && !inst.url && inst.kind !== 'stdio' && inst.kind !== 'mcp-stdio' && inst.kind !== 'oauth');
      var statusBadge = inst
        ? (inst.status === 'auth-required'
            ? '<span class="badge">' + esc(t('需要授权', 'Auth required')) + '</span>'
            : inst.status === 'connected' || enabled
            ? '<span class="badge badge-success">' + esc(t('已启用', 'Active')) + '</span>'
            : '<span class="badge">' + esc(t('已安装', 'Installed')) + '</span>')
        : '<span class="badge">' + esc(item.transport || 'mcp') + '</span>';
      if (hasNoExecutorWarning) {
        statusBadge += ' <span class="badge" style="background:rgba(245,158,11,0.16);color:#b45309;border-color:rgba(245,158,11,0.35)" title="' + esc(t('此工具需要配置 HTTP 动作、Remote MCP 或 Composio 才能执行', 'Requires HTTP actions, Remote MCP, or Composio to execute')) + '">' + esc(t('无执行器', 'No executor')) + '</span>';
      }

      var chipsHtml = tools.map(function (tl) {
        var tName = typeof tl === 'string' ? tl : tl.name;
        var tExposed = (typeof tl === 'object' && tl && tl.exposedName) ? String(tl.exposedName) : '';
        var titleAttr = (tExposed && tExposed !== tName) ? ' title="' + esc(tExposed) + '"' : '';
        var isDis = disabledTools.indexOf(tName) >= 0;
        return '<button type="button" class="tool-chip' + (isDis ? ' disabled' : '') + '"' + titleAttr + ' data-toggle-tool="' + esc(inst ? inst.id : item.id) + '" data-tool-name="' + esc(tName) + '">' + esc(tName) + '</button>';
      }).join('');

      return (
        '<div class="connector-card">' +
        '<div class="row" style="justify-content:space-between;flex-wrap:nowrap;align-items:flex-start;gap:10px">' +
        '<div class="row" style="gap:10px;min-width:0;flex:1;align-items:flex-start;flex-wrap:nowrap">' +
        renderBrandLogoTile(item.id, item.name, 'sm') +
        '<div style="min-width:0;flex:1">' +
        '<div class="row" style="gap:6px"><strong>' + esc(t(item.nameZh || item.name, item.name)) + '</strong>' + statusBadge + '</div>' +
        '<div style="font-size:12px;color:var(--text-secondary);margin-top:3px">' + esc(t(item.descriptionZh || item.description || '', item.description || '')) + '</div>' +
        '</div>' +
        '</div>' +
        switchHtml('', enabled, 'data-conn-toggle="' + esc(item.id) + '"') +
        '</div>' +
        (chipsHtml ? '<div class="tool-chips">' + chipsHtml + '</div>' : '') +
        '<div class="row" style="margin-top:auto;padding-top:4px;gap:6px">' +
        '<button type="button" class="btn btn-secondary btn-xs" data-conn-test="' + esc(inst ? inst.id : item.id) + '">' + esc(t('测试', 'Test')) + '</button>' +
        '<button type="button" class="btn btn-secondary btn-xs" data-conn-cfg="' + esc(item.id) + '">' + esc(item.authType === 'oauth' || item.kind === 'oauth' ? t('授权', 'Auth') : t('配置', 'Config')) + '</button>' +
        (inst && (item.category === 'custom' || !BUILTIN_CONNECTOR_CATALOG.some(function (b) { return b.id === item.id; }))
          ? '<button type="button" class="btn btn-danger btn-xs" data-conn-del="' + esc(inst.id) + '">' + esc(t('删除', 'Delete')) + '</button>'
          : '') +
        '</div>' +
        '</div>'
      );
    }).join('');

    return cardsHtml || '<div class="card" style="grid-column:1/-1;color:var(--text-muted)">' + esc(t('没有匹配的连接器', 'No matching connectors')) + '</div>';
  }

  function renderPluginsMarketGridHtml() {
    var catalog = (state.pluginCatalog || []).filter(function (p) { return !isMcpConnectorDuplicate(p.id); });
    var q = (state.pluginSearch || '').trim().toLowerCase();
    var filteredMarket = catalog.filter(function (item) {
      if (state.pluginCategory && state.pluginCategory !== 'all' && item.category !== state.pluginCategory) return false;
      if (q) {
        var nm = typeof item.name === 'object' ? (item.name.zh + ' ' + item.name.en) : String(item.name || '');
        var ds = typeof item.description === 'object' ? (item.description.zh + ' ' + item.description.en) : String(item.description || '');
        if ((item.id + ' ' + nm + ' ' + ds).toLowerCase().indexOf(q) === -1) return false;
      }
      return true;
    });

    var marketHtml = filteredMarket.map(function (item) {
      var nm = typeof item.name === 'object' ? t(item.name.zh || item.name.en, item.name.en || item.name.zh) : String(item.name || item.id);
      var ds = typeof item.description === 'object' ? t(item.description.zh || item.description.en, item.description.en || item.description.zh) : String(item.description || '');
      var slotChips = (item.slots || []).map(function (s) { return '<span class="tool-chip">' + esc(s) + '</span>'; }).join('');
      return (
        '<div class="connector-card">' +
        '<div class="row" style="gap:10px;align-items:flex-start;flex-wrap:nowrap">' +
        renderBrandLogoTile(item.id, nm, 'sm') +
        '<div style="min-width:0;flex:1">' +
        '<div class="row" style="gap:6px"><strong>' + esc(nm) + '</strong><span class="badge">' + esc(item.category || 'ui') + '</span>' + (item.installed ? '<span class="badge badge-success">' + esc(t('已安装', 'Installed')) + '</span>' : '') + '</div>' +
        '<div style="font-size:11.5px;color:var(--text-muted);margin-top:2px">v' + esc(item.version || '1.0.0') + ' · ' + esc(item.author || 'RokBot') + '</div>' +
        '</div>' +
        '</div>' +
        '<div style="font-size:12.5px;color:var(--text-secondary)">' + esc(ds) + '</div>' +
        (slotChips ? '<div class="tool-chips">' + slotChips + '</div>' : '') +
        '<div class="row" style="margin-top:auto;padding-top:4px;justify-content:flex-end">' +
        (item.installed
          ? '<span style="font-size:12px;color:var(--text-muted)">' + esc(t('已安装', 'Installed')) + '</span>'
          : '<button type="button" class="btn btn-secondary btn-xs" data-plugin-install="' + esc(item.id) + '">' + esc(t('安装', 'Install')) + '</button>') +
        '</div>' +
        '</div>'
      );
    }).join('');

    return marketHtml || '<div class="card" style="grid-column:1/-1;color:var(--text-muted)">' + esc(t('没有匹配的插件', 'No matching plugins')) + '</div>';
  }

  function renderPluginsInnerHtml() {
    var installed = (state.plugins || []).filter(function (p) { return !isMcpConnectorDuplicate(p.id); });
    var cats = (typeof PLUGIN_CATEGORIES !== 'undefined' && PLUGIN_CATEGORIES) ? PLUGIN_CATEGORIES : [
      { id: 'all', zh: '全部', en: 'All' },
      { id: 'ui', zh: 'UI 槽位与主题', en: 'UI & Themes' },
      { id: 'productivity', zh: '效率工具', en: 'Productivity' },
      { id: 'development', zh: '研发扩展', en: 'Development' },
      { id: 'automation', zh: '自动化', en: 'Automation' },
      { id: 'ai', zh: 'AI 能力', en: 'AI' }
    ];
    var catPills = cats.map(function (c) {
      return '<button type="button" class="pill-btn' + ((state.pluginCategory || 'all') === c.id ? ' active' : '') + '" data-plugin-cat="' + esc(c.id) + '">' + esc(t(c.zh, c.en)) + '</button>';
    }).join('');

    var installedHtml = installed.map(function (p) {
      var caps = (p.capabilities || []).map(function (c) { return '<span class="badge">' + esc(c) + '</span>'; }).join('');
      return (
        '<div class="list-row">' +
        '<div class="row" style="gap:12px;min-width:0;flex:1">' +
        renderBrandLogoTile(p.id, p.name, 'sm') +
        '<div style="min-width:0;flex:1">' +
        '<div class="row" style="gap:6px"><strong>' + esc(p.name) + '</strong><span class="badge">v' + esc(p.version || '1.0.0') + '</span><span class="badge badge-info">' + esc(p.source || 'marketplace') + '</span>' + caps + '</div>' +
        '<div style="font-size:12px;color:var(--text-secondary);margin-top:3px">' + esc(p.description || '') + '</div>' +
        '</div>' +
        '</div>' +
        '<div class="row" style="gap:8px">' +
        '<button type="button" class="btn btn-secondary btn-xs" data-plugin-inspect="' + esc(p.id) + '">' + esc(t('查看', 'Details')) + '</button>' +
        switchHtml('', Boolean(p.enabled), 'data-plugin-toggle="' + esc(p.id) + '"') +
        (p.removable !== false ? '<button type="button" class="btn btn-danger btn-xs" data-plugin-uninstall="' + esc(p.id) + '">' + esc(t('卸载', 'Uninstall')) + '</button>' : '') +
        '</div>' +
        '</div>'
      );
    }).join('');

    return (
      '<div data-page="plugins">' +
      '<div class="row" style="justify-content:space-between;margin-bottom:10px;gap:8px;flex-wrap:wrap">' +
      '<span class="section-title">' + esc(t('已安装插件', 'Installed Plugins')) + '</span>' +
      '<div class="row" style="gap:6px">' +
      '<button type="button" class="btn btn-sm" id="installCustomPluginBtn">+ ' + esc(t('导入插件 JSON', 'Import JSON')) + '</button>' +
      '<button type="button" class="btn btn-sm btn-secondary" id="hostRestartBtn">' + esc(t('重启 Host', 'Restart Host')) + '</button>' +
      '</div>' +
      '</div>' +
      '<div style="font-size:12px;color:var(--text-muted);margin:-4px 0 10px">' + esc(t('插件及其工具在 Host 重启后生效，点右上角「重启 Host」。', 'Plugins and their server-side tools take effect after restarting the Host — use "Restart Host".')) + '</div>' +
      '<div class="card-flush" style="margin-bottom:18px">' +
      (installedHtml || '<div class="list-row" style="color:var(--text-muted)">' + esc(t('暂无已安装扩展插件', 'No plugins installed yet')) + '</div>') +
      '</div>' +
      '<div class="section-head" style="margin-top:8px"><span class="section-title">' + esc(t('插件市场 (Plugins Marketplace)', 'Plugins Marketplace')) + '</span></div>' +
      '<div class="row" style="margin-bottom:14px;gap:10px">' +
      '<input class="input" id="pluginSearchInput" style="max-width:260px" placeholder="' + esc(t('搜索插件与 UI 扩展...', 'Search plugins...')) + '" value="' + esc(state.pluginSearch || '') + '" />' +
      '<div class="row" style="gap:6px;flex:1">' + catPills + '</div>' +
      '</div>' +
      '<div class="connector-grid" id="pluginsMarketWrap">' + renderPluginsMarketGridHtml() + '</div>' +
      '</div>'
    );
  }

  function renderSkillsAndAutomationsHtml() {
    var skills = state.skills || [];
    var skillReviews = state.skillReviews || [];
    var automations = state.automations || [];

    var skillRows = skills.map(function (s) {
      var scopeBadge = s.agentId
        ? '<span class="badge">' + esc(s.agentId) + '</span>'
        : '<span class="badge badge-info">' + esc(t('全局共享', 'Global')) + '</span>';
      var verBadge = s.version ? '<span class="mono" style="font-size:11px;color:var(--text-muted)">v' + esc(String(s.version)) + '</span>' : '';
      return (
        '<tr>' +
        '<td><div class="row" style="gap:6px;align-items:center;flex-wrap:wrap"><strong>' + esc(s.name || s.id) + '</strong>' + scopeBadge + verBadge + '</div><div class="mono" style="font-size:11px;color:var(--text-muted)">' + esc(s.id) + '</div></td>' +
        '<td style="font-size:12.5px;color:var(--text-secondary)">' + esc(s.description || '-') + '</td>' +
        '<td>' + switchHtml('', s.published !== undefined ? Boolean(s.published) : (s.enabled !== false), 'data-skill-toggle="' + esc(s.id) + '"') + '</td>' +
        '<td class="row" style="gap:6px">' +
        '<button type="button" class="btn btn-secondary btn-xs" data-skill-edit="' + esc(s.id) + '">' + esc(t('编辑', 'Edit')) + '</button>' +
        '<button type="button" class="btn btn-danger btn-xs" data-skill-del="' + esc(s.id) + '">' + esc(t('删除', 'Delete')) + '</button>' +
        '</td>' +
        '</tr>'
      );
    }).join('');

    var reviewRows = skillReviews.map(function (r) {
      var isGlob = Boolean(r.isGlobal || r.scope === 'global');
      var rScopeBadge = isGlob
        ? '<span class="badge badge-warning">' + esc(t('全局共享', 'Global')) + '</span>'
        : '<span class="badge">' + esc(t('Bot 私有', 'Agent')) + '</span>';
      var botLabel = r.agentName || r.agentId || '-';
      return (
        '<tr>' +
        '<td><div class="row" style="gap:6px;align-items:center;flex-wrap:wrap"><strong>' + esc(r.skillName || r.skillId || r.id) + '</strong>' + rScopeBadge + '</div><div class="mono" style="font-size:11px;color:var(--text-muted)">' + esc(r.id) + '</div></td>' +
        '<td style="font-size:12px">' + esc(botLabel) + '</td>' +
        '<td style="font-size:12.5px;color:var(--text-secondary)">' + esc(r.reason || r.description || '-') + '</td>' +
        '<td class="row" style="gap:6px">' +
        '<button type="button" class="btn btn-secondary btn-xs" data-skill-review-diff="' + esc(r.id) + '">' + esc(t('查看差异', 'Diff')) + '</button>' +
        '<button type="button" class="btn btn-xs" data-skill-review-approve="' + esc(r.id) + '">' + esc(t('批准', 'Approve')) + '</button>' +
        '<button type="button" class="btn btn-danger btn-xs" data-skill-review-reject="' + esc(r.id) + '">' + esc(t('拒绝', 'Reject')) + '</button>' +
        '</td>' +
        '</tr>'
      );
    }).join('');

    var autoRows = automations.map(function (a) {
      var policy = a.unattendedPolicy || a.unattended_policy || 'ask';
      var policyCls = policy === 'allow-all' ? ' badge-danger' : (policy === 'allow-read-only' ? ' badge-info' : (policy === 'skip' ? ' badge-warning' : ''));
      return (
        '<tr>' +
        '<td><strong>' + esc(a.name || a.title || a.id) + '</strong><div class="mono" style="font-size:11px;color:var(--text-muted)">' + esc(a.agentId || a.agent_id || '-') + '</div></td>' +
        '<td class="mono" style="font-size:12px">' + esc((a.schedule && typeof a.schedule === 'object' ? (a.schedule.cron || a.schedule.rrule || a.schedule.kind) : a.schedule) || a.cron || a.rrule || '-') + '</td>' +
        '<td><span class="badge' + policyCls + '">' + esc(policy) + '</span></td>' +
        '<td>' + switchHtml('', Boolean(a.enabled !== false && a.status !== 'paused'), 'data-auto-toggle="' + esc(a.id) + '"') + '</td>' +
        '<td style="font-size:12px">' + esc(a.lastRunAtMs ? fmtTime(a.lastRunAtMs) : '-') + '</td>' +
        '<td class="row" style="gap:6px">' +
        '<button type="button" class="btn btn-secondary btn-xs" data-auto-edit="' + esc(a.id) + '">' + esc(t('编辑', 'Edit')) + '</button>' +
        '<button type="button" class="btn btn-secondary btn-xs" data-auto-run="' + esc(a.id) + '">' + esc(t('立即运行', 'Run Now')) + '</button>' +
        '<button type="button" class="btn btn-danger btn-xs" data-auto-del="' + esc(a.id) + '">' + esc(t('删除', 'Delete')) + '</button>' +
        '</td>' +
        '</tr>'
      );
    }).join('');

    return (
      '<div class="card-flush" style="margin-bottom:16px">' +
      '<div class="row" style="padding:12px 16px;border-bottom:1px solid var(--border-subtle);justify-content:space-between">' +
      '<strong style="font-size:14px">' + esc(t('技能库 (Skills)', 'Skills')) + ' <span class="badge">' + skills.length + '</span></strong>' +
      '<button type="button" class="btn btn-sm" id="addSkillBtn">+ ' + esc(t('新建技能', 'New Skill')) + '</button>' +
      '</div>' +
      '<div class="table-wrap"><table><thead><tr><th>' + esc(t('名称 / 范围', 'Name / Scope')) + '</th><th>' + esc(t('描述', 'Description')) + '</th><th>' + esc(t('启用', 'Enabled')) + '</th><th></th></tr></thead><tbody>' +
      (skillRows || '<tr><td colspan="4" style="color:var(--text-muted);text-align:center;padding:20px">' + esc(t('暂无自定义技能', 'No skills configured yet')) + '</td></tr>') +
      '</tbody></table></div>' +
      '</div>' +

      '<div class="card-flush" style="margin-bottom:16px">' +
      '<div class="row" style="padding:12px 16px;border-bottom:1px solid var(--border-subtle);justify-content:space-between">' +
      '<strong style="font-size:14px">' + esc(t('待审技能提案 (Pending Skill Reviews)', 'Pending Skill Reviews')) + ' <span class="badge">' + skillReviews.length + '</span></strong>' +
      '</div>' +
      '<div class="table-wrap"><table><thead><tr><th>' + esc(t('技能 / 范围', 'Skill / Scope')) + '</th><th>' + esc(t('提案 Bot', 'Proposing Bot')) + '</th><th>' + esc(t('原因', 'Reason')) + '</th><th></th></tr></thead><tbody>' +
      (reviewRows || '<tr><td colspan="4" style="color:var(--text-muted);text-align:center;padding:20px">' + esc(t('暂无待审提案', 'No pending skill reviews')) + '</td></tr>') +
      '</tbody></table></div>' +
      '</div>' +

      '<div class="card-flush">' +
      '<div class="row" style="padding:12px 16px;border-bottom:1px solid var(--border-subtle);justify-content:space-between">' +
      '<strong style="font-size:14px">' + esc(t('定时任务 (Automations)', 'Automations')) + ' <span class="badge">' + automations.length + '</span></strong>' +
      '<button type="button" class="btn btn-sm" id="addAutomationBtn">+ ' + esc(t('新建定时任务', 'New Automation')) + '</button>' +
      '</div>' +
      '<div class="table-wrap"><table><thead><tr><th>' + esc(t('任务 / Bot', 'Name / Bot')) + '</th><th>' + esc(t('周期', 'Schedule')) + '</th><th>' + esc(t('无人值守策略', 'Unattended Policy')) + '</th><th>' + esc(t('启用', 'Enabled')) + '</th><th>' + esc(t('上次执行', 'Last Run')) + '</th><th></th></tr></thead><tbody>' +
      (autoRows || '<tr><td colspan="6" style="color:var(--text-muted);text-align:center;padding:20px">' + esc(t('暂无定时任务', 'No automations configured yet')) + '</td></tr>') +
      '</tbody></table></div>' +
      '</div>'
    );
  }

  function renderConnectorsPage() {
    if (!state.extSubTab) state.extSubTab = 'connectors';
    var installedById = {};
    (state.connectors || []).forEach(function (c) {
      installedById[c.catalogId || c.id] = c;
      installedById[c.id] = c;
    });
    var cuaEnabled = state.computerControlEnabled !== undefined ? Boolean(state.computerControlEnabled) : true;
    var computers = state.computers || [];

    var filterPills = CATEGORY_LABELS.map(function (cat) {
      return '<button type="button" class="pill-btn' + ((state.connectorCategory || 'all') === cat.id ? ' active' : '') + '" data-conn-cat="' + esc(cat.id) + '">' + esc(t(cat.zh, cat.en)) + '</button>';
    }).join('');

    var subTabsHtml =
      '<div class="subtab-bar">' +
      '<button type="button" class="subtab-btn' + (state.extSubTab === 'connectors' ? ' active' : '') + '" data-ext-subtab="connectors">' + esc(t('连接器与 MCP', 'Connectors & MCP')) + '<span class="subtab-count">' + (state.connectors || []).length + '</span></button>' +
      '<button type="button" class="subtab-btn' + (state.extSubTab === 'plugins' ? ' active' : '') + '" data-ext-subtab="plugins">' + esc(t('UI 插件扩展平台', 'Plugins Platform')) + '<span class="subtab-count">' + (state.plugins || []).length + '</span></button>' +
      '<button type="button" class="subtab-btn' + (state.extSubTab === 'skills' ? ' active' : '') + '" data-ext-subtab="skills">' + esc(t('技能与定时任务', 'Skills & Automations')) + '<span class="subtab-count">' + ((state.skills || []).length + (state.automations || []).length) + '</span></button>' +
      '</div>';

    var bodyHtml = '';
    if (state.extSubTab === 'plugins') {
      bodyHtml = renderPluginsInnerHtml();
    } else if (state.extSubTab === 'skills') {
      bodyHtml = renderSkillsAndAutomationsHtml();
    } else {
      bodyHtml =
        '<div class="cua-featured" data-connector="cua-driver">' +
        '<div class="row" style="justify-content:space-between;align-items:flex-start">' +
        '<div class="row" style="gap:14px;align-items:flex-start">' +
        renderBrandLogoTile('cua-driver', 'CUA', 'lg') +
        '<div>' +
        '<div class="row" style="gap:8px">' +
        '<strong style="font-size:16px">' + esc(t('原生电脑控制 (Native CUA)', 'Native Computer Control (CUA)')) + '</strong>' +
        '<span class="badge ' + (cuaEnabled ? 'badge-success' : '') + '">' + esc(cuaEnabled ? t('已启用', 'Enabled') : t('已暂停', 'Paused')) + '</span>' +
        '<span class="badge badge-info">' + computers.length + esc(t(' 台在线桌面', ' Desktop(s)')) + '</span>' +
        '</div>' +
        '<p style="margin:6px 0 10px;font-size:13px;color:var(--text-secondary)">' +
        esc(t('内置原生跨平台桌面控制（非插件），支持 computer_observe / zoom / act（批量动作与 0–999 归一化坐标）、AX 树与急停。', 'Built-in native cross-platform computer control (not a plugin) with computer_observe / zoom / act, AX tree & emergency stop.')) +
        '</p>' +
        '<div class="tool-chips">' +
        ['computer_observe', 'computer_zoom', 'computer_act', 'computer_window', 'computer_displays', 'computer_permissions'].map(function (fn) {
          return '<span class="tool-chip">' + esc(fn) + '</span>';
        }).join('') +
        '</div>' +
        '</div>' +
        '</div>' +
        '<div class="row" style="gap:8px">' +
        switchHtml('cuaDriverSwitch', cuaEnabled) +
        '<button type="button" class="btn btn-secondary btn-xs" id="testCuaBtn">' + esc(t('测试', 'Test')) + '</button>' +
        '</div>' +
        '</div>' +
        '</div>' +

        '<div class="row" style="margin-bottom:14px;gap:10px">' +
        '<input class="input" id="connSearchInput" style="max-width:260px" placeholder="' + esc(t('搜索连接器或工具...', 'Search connectors...')) + '" value="' + esc(state.connectorSearch || '') + '" />' +
        '<div class="row" style="gap:6px;flex:1">' + filterPills + '</div>' +
        '</div>' +

        '<div class="connector-grid" id="connectorsGridWrap">' + renderConnectorsGridHtml() + '</div>';
    }

    return (
      '<section data-page="connectors">' +
      '<div class="page-header">' +
      '<div><h1 class="page-title">' + esc(t('扩展与工具', 'Extensions & Tools')) + '</h1><p class="page-sub">' + esc(t('统一管理外部连接器/MCP、桌面 CUA 驱动、UI 插件扩展平台、技能库与定时任务', 'Manage Connectors/MCP, Desktop CUA, UI Plugins Platform, Skills & Automations')) + '</p></div>' +
      '<div class="row">' +
      '<button type="button" class="btn btn-secondary btn-sm" id="importRokAppBtn">' + esc(t('导入', 'Import')) + '</button>' +
      '<button type="button" class="btn btn-sm" id="addCustomMcpBtn">+ MCP</button>' +
      '</div>' +
      '</div>' +
      subTabsHtml +
      bodyHtml +
      '</section>'
    );
  }

  function renderPluginsPage() {
    return (
      '<section data-page="plugins">' +
      '<div class="page-header">' +
      '<div><h1 class="page-title">' + esc(t('插件扩展平台 (Plugins & UI Slots)', 'Plugins & UI Extensions')) + '</h1><p class="page-sub">' + esc(t('支持声明式 UI 槽位、主题 Token、斜杠命令与自定义插件 JSON 安装', 'Declarative UI slots, theme tokens, slash commands & custom plugin JSON installer')) + '</p></div>' +
      '<div class="row">' +
      '<button type="button" class="btn btn-secondary btn-sm" id="pluginsGoConnectorsBtn">' + esc(t('连接器', 'Connectors')) + '</button>' +
      '</div>' +
      '</div>' +
      renderPluginsInnerHtml() +
      '</section>'
    );
  }

  function bindConnectorGridItemEvents() {
    var toggles = document.querySelectorAll('[data-conn-toggle]');
    for (var tg = 0; tg < toggles.length; tg++) {
      toggles[tg].onchange = async function () {
        var cid = this.getAttribute('data-conn-toggle');
        var enabled = this.checked;
        var cat = (state.connectorCatalog || []).find(function (c) { return c.id === cid; }) || { id: cid, name: cid, kind: 'mcp-http' };
        try {
          await api('/connectors', { method: 'POST', body: JSON.stringify({ id: cid, catalogId: cid, name: cat.name, kind: cat.kind || (cat.transport === 'stdio' ? 'mcp-stdio' : (cat.transport || 'mcp-http')), category: cat.category || 'custom', enabled: enabled }) });
          toast((enabled ? t('已启用 ', 'Enabled ') : t('已停用 ', 'Disabled ')) + cat.name, 'success');
          await loadConnectors();
          render();
        } catch (e) {
          this.checked = !enabled;
          toast(e.message, 'danger');
        }
      };
    }
    var tests = document.querySelectorAll('[data-conn-test]');
    for (var ts = 0; ts < tests.length; ts++) {
      tests[ts].onclick = async function () {
        var cid = this.getAttribute('data-conn-test');
        try {
          var r = await api('/connectors/' + encodeURIComponent(cid) + '/test', { method: 'POST', body: '{}' });
          toast((r.ok !== false ? t('连接正常: ', 'Connected: ') : t('连接异常: ', 'Error: ')) + (r.message || r.status || cid), r.ok !== false ? 'success' : 'danger');
          await loadConnectors();
          render();
        } catch (e) { toast(e.message, 'danger'); }
      };
    }
    var cfgs = document.querySelectorAll('[data-conn-cfg]');
    for (var cf = 0; cf < cfgs.length; cf++) {
      cfgs[cf].onclick = function () {
        openConnectorConfigModal(this.getAttribute('data-conn-cfg'));
      };
    }
    var dels = document.querySelectorAll('[data-conn-del]');
    for (var dl = 0; dl < dels.length; dl++) {
      dels[dl].onclick = function () {
        var cid = this.getAttribute('data-conn-del');
        confirmModal({
          title: t('删除连接器', 'Delete Connector'),
          message: t('确定移除连接器「' + cid + '」吗？', 'Remove connector "' + cid + '"?'),
          confirmLabel: t('删除', 'Delete'),
          cancelLabel: t('取消', 'Cancel'),
          danger: true,
          onConfirm: async function () {
            try {
              await api('/connectors/' + encodeURIComponent(cid), { method: 'DELETE' });
              toast(t('连接器已移除', 'Connector deleted'), 'success');
              await loadConnectors();
              render();
            } catch (e) { toast(e.message, 'danger'); }
          }
        });
      };
    }
    var toolBtns = document.querySelectorAll('[data-toggle-tool]');
    for (var tb = 0; tb < toolBtns.length; tb++) {
      toolBtns[tb].onclick = async function () {
        var cid = this.getAttribute('data-toggle-tool');
        var tName = this.getAttribute('data-tool-name');
        var inst = (state.connectors || []).find(function (c) { return c.id === cid || c.catalogId === cid; });
        var curDisabled = (inst && inst.disabledTools) ? inst.disabledTools.slice() : [];
        var idx = curDisabled.indexOf(tName);
        if (idx >= 0) curDisabled.splice(idx, 1); else curDisabled.push(tName);
        try {
          await api('/connectors', { method: 'POST', body: JSON.stringify({ id: cid, catalogId: cid, name: (inst && inst.name) || cid, enabled: true, disabledTools: curDisabled }) });
          await loadConnectors();
          render();
        } catch (e) { toast(e.message, 'danger'); }
      };
    }
  }

  function bindSkillsAndAutomationsEvents() {
    var addSkillBtn = document.getElementById('addSkillBtn');
    if (addSkillBtn) addSkillBtn.onclick = function () {
      var body =
        '<form id="newSkillForm">' +
        '<div class="field-group"><label class="field-label">' + esc(t('技能名称', 'Skill Name')) + '</label><input class="input" id="skName" required /></div>' +
        '<div class="field-group"><label class="field-label">' + esc(t('描述', 'Description')) + '</label><input class="input" id="skDesc" /></div>' +
        '<div class="field-group"><label class="field-label">' + esc(t('指令内容 (Markdown)', 'Instructions (Markdown)')) + '</label><textarea class="textarea" id="skBody" required></textarea></div>' +
        '<div class="row" style="justify-content:flex-end;margin-top:12px"><button type="submit" class="btn">' + esc(t('创建技能', 'Create Skill')) + '</button></div>' +
        '</form>';
      openModal(t('新建技能', 'New Skill'), body, function (close) {
        document.getElementById('newSkillForm').onsubmit = async function (e) {
          e.preventDefault();
          try {
            await api('/skills', {
              method: 'POST',
              body: JSON.stringify({
                name: document.getElementById('skName').value.trim(),
                description: document.getElementById('skDesc').value.trim(),
                content: document.getElementById('skBody').value
              })
            });
            close();
            toast(t('技能已创建', 'Skill created'), 'success');
            await loadSkillsAndAutomations();
            render();
          } catch (err) { toast(err.message, 'danger'); }
        };
      });
    };

    var skTogs = document.querySelectorAll('[data-skill-toggle]');
    for (var i = 0; i < skTogs.length; i++) {
      skTogs[i].onchange = async function () {
        var sid = this.getAttribute('data-skill-toggle');
        var nextChecked = this.checked;
        try {
          await api('/skills/' + encodeURIComponent(sid), { method: 'PATCH', body: JSON.stringify({ published: nextChecked }) });
          toast(nextChecked ? t('技能已启用', 'Skill enabled') : t('技能已停用', 'Skill disabled'), 'success');
        } catch (err) {
          this.checked = !nextChecked;
          toast(err.message, 'danger');
        }
      };
    }

    var skEdits = document.querySelectorAll('[data-skill-edit]');
    for (var se = 0; se < skEdits.length; se++) {
      skEdits[se].onclick = function () {
        var sid = this.getAttribute('data-skill-edit');
        var sk = (state.skills || []).find(function (x) { return x.id === sid; });
        if (!sk) return;
        var scopeLabel = sk.agentId ? sk.agentId : t('全局共享', 'Global');
        var isPub = sk.published !== undefined ? Boolean(sk.published) : (sk.enabled !== false);
        var body =
          '<form id="editSkillForm">' +
          '<div style="margin-bottom:10px;font-size:12px;color:var(--text-secondary)">' + esc(t('范围：', 'Scope: ')) + '<span class="badge' + (sk.agentId ? '' : ' badge-info') + '">' + esc(scopeLabel) + '</span></div>' +
          '<div class="field-group"><label class="field-label">' + esc(t('技能名称', 'Skill Name')) + '</label><input class="input" id="eskName" required /></div>' +
          '<div class="field-group"><label class="field-label">' + esc(t('描述', 'Description')) + '</label><input class="input" id="eskDesc" /></div>' +
          '<div class="field-group"><label class="field-label">' + esc(t('指令内容 (Markdown)', 'Instructions (Markdown)')) + '</label><textarea class="textarea" id="eskBody" style="min-height:180px" required></textarea></div>' +
          '<div class="field-group">' + switchRowHtml('eskPub', isPub, esc(t('已发布 / 启用', 'Published / Enabled')), '', { inline: true }) + '</div>' +
          '<div class="row" style="justify-content:flex-end;margin-top:12px"><button type="submit" class="btn">' + esc(t('保存修改', 'Save Changes')) + '</button></div>' +
          '</form>';
        openModal(t('编辑技能', 'Edit Skill') + ': ' + (sk.name || sk.id), body, function (close) {
          document.getElementById('eskName').value = sk.name || '';
          document.getElementById('eskDesc').value = sk.description || '';
          document.getElementById('eskBody').value = sk.content || '';
          document.getElementById('editSkillForm').onsubmit = async function (e) {
            e.preventDefault();
            try {
              await api('/skills/' + encodeURIComponent(sid), {
                method: 'PATCH',
                body: JSON.stringify({
                  name: document.getElementById('eskName').value.trim(),
                  description: document.getElementById('eskDesc').value.trim(),
                  content: document.getElementById('eskBody').value,
                  published: document.getElementById('eskPub').checked
                })
              });
              close();
              toast(t('技能已更新', 'Skill updated'), 'success');
              await loadSkillsAndAutomations();
              render();
            } catch (err) { toast(err.message, 'danger'); }
          };
        });
      };
    }

    var handleReviewDecision = async function (rid, action, closeModalFn) {
      try {
        await api('/skills/reviews/' + encodeURIComponent(rid) + '/' + action, { method: 'POST', body: '{}' });
        if (closeModalFn) closeModalFn();
        toast(action === 'approve' ? t('已批准并应用提案', 'Proposal approved') : t('已拒绝提案', 'Proposal rejected'), 'success');
        await loadSkillsAndAutomations();
        render();
      } catch (err) { toast(err.message, 'danger'); }
    };

    var srDiffs = document.querySelectorAll('[data-skill-review-diff]');
    for (var srd = 0; srd < srDiffs.length; srd++) {
      srDiffs[srd].onclick = function () {
        var rid = this.getAttribute('data-skill-review-diff');
        var rev = (state.skillReviews || []).find(function (x) { return x.id === rid; });
        if (!rev) return;
        var isGlob = Boolean(rev.isGlobal || rev.scope === 'global');
        var scopeWarn = isGlob
          ? '<div style="padding:8px 10px;border-radius:8px;background:rgba(245,158,11,0.12);font-size:12px;margin-bottom:10px">' + esc(t('此提案将直接修改全局共享技能（对所有 Bot 生效），仅管理员可批准。', 'This proposal modifies a global shared skill affecting all bots (admin approval required).')) + '</div>'
          : '';
        var body =
          scopeWarn +
          '<div style="margin-bottom:8px;font-size:12px;color:var(--text-secondary)">' + esc(t('提案原因：', 'Reason: ')) + esc(rev.reason || '-') + '</div>' +
          '<div class="skill-diff-grid" style="display:grid;grid-template-columns:1fr 1fr;gap:10px">' +
          '<div><div class="field-label">' + esc(t('当前内容', 'Previous Content')) + '</div><pre class="mono" style="white-space:pre-wrap;word-break:break-word;font-size:11.5px;padding:10px;border-radius:8px;border:1px solid var(--border-subtle);max-height:300px;overflow:auto">' + esc(rev.previousContent || '') + '</pre></div>' +
          '<div><div class="field-label">' + esc(t('提案内容', 'Proposed Content')) + '</div><pre class="mono" style="white-space:pre-wrap;word-break:break-word;font-size:11.5px;padding:10px;border-radius:8px;border:1px solid var(--border-subtle);max-height:300px;overflow:auto">' + esc(rev.proposedContent || '') + '</pre></div>' +
          '</div>' +
          '<div class="row" style="justify-content:flex-end;gap:8px;margin-top:14px">' +
          '<button type="button" class="btn btn-danger btn-sm" id="modalSrRejectBtn">' + esc(t('拒绝', 'Reject')) + '</button>' +
          '<button type="button" class="btn btn-sm" id="modalSrApproveBtn">' + esc(t('批准并应用', 'Approve & Apply')) + '</button>' +
          '</div>';
        openModal(t('技能提案差异', 'Skill Review Diff') + ': ' + (rev.skillName || rev.id), body, function (close) {
          var rej = document.getElementById('modalSrRejectBtn');
          if (rej) rej.onclick = function () { handleReviewDecision(rid, 'reject', close); };
          var app = document.getElementById('modalSrApproveBtn');
          if (app) app.onclick = function () { handleReviewDecision(rid, 'approve', close); };
        });
      };
    }

    var srApps = document.querySelectorAll('[data-skill-review-approve]');
    for (var sra = 0; sra < srApps.length; sra++) {
      srApps[sra].onclick = function () {
        var rid = this.getAttribute('data-skill-review-approve');
        handleReviewDecision(rid, 'approve');
      };
    }

    var srRejs = document.querySelectorAll('[data-skill-review-reject]');
    for (var srj = 0; srj < srRejs.length; srj++) {
      srRejs[srj].onclick = function () {
        var rid = this.getAttribute('data-skill-review-reject');
        handleReviewDecision(rid, 'reject');
      };
    }

    var skDels = document.querySelectorAll('[data-skill-del]');
    for (var sd = 0; sd < skDels.length; sd++) {
      skDels[sd].onclick = function () {
        var sid = this.getAttribute('data-skill-del');
        confirmModal({
          title: t('删除技能', 'Delete Skill'),
          message: t('确定删除该技能吗？', 'Delete this skill?'),
          confirmLabel: t('删除', 'Delete'),
          cancelLabel: t('取消', 'Cancel'),
          danger: true,
          onConfirm: async function () {
            try {
              await api('/skills/' + encodeURIComponent(sid), { method: 'DELETE' });
              toast(t('技能已删除', 'Skill deleted'), 'success');
              await loadSkillsAndAutomations();
              render();
            } catch (err) { toast(err.message, 'danger'); }
          }
        });
      };
    }

    function openAutomationModal(existing) {
      var isEdit = Boolean(existing);
      var bots = (state.bots && state.bots.length > 0 ? state.bots : state.agents) || [];
      var curAgent = existing ? (existing.agentId || existing.agent_id || '') : '';
      var botOpts = bots.map(function (b) {
        return '<option value="' + esc(b.id) + '"' + (b.id === curAgent ? ' selected' : '') + '>' + esc(b.name || b.id) + '</option>';
      }).join('');
      var isAdmin = Boolean(state.user && state.user.role === 'admin');
      var curPolicy = (existing && (existing.unattendedPolicy || existing.unattended_policy)) || 'ask';
      var policyDescriptions = {
        'ask': t('遇到需审批操作时发送审批卡等待人工确认（无人响应时自动超时跳过）', 'Prompts with an approval card for gated actions (expires safely if unattended)'),
        'allow-read-only': t('自动放行只读工具与安全只读命令，写入或高风险操作仍需审批', 'Auto-allows verified read-only tools/commands; mutating actions still require approval'),
        'skip': t('遇到需要审批的操作时直接跳过且不阻塞任务执行', 'Skips any approval-gated action immediately without blocking the routine'),
        'allow-all': t('自动放行全部审批（仅管理员可配置，仍受全局拦截规则约束）', 'Auto-allows all approval-gated actions (admin-only; global block rules still apply)')
      };
      var policyOpts =
        '<option value="ask"' + (curPolicy === 'ask' ? ' selected' : '') + '>' + esc(t('ask — 弹出审批卡', 'ask — Prompt for approval')) + '</option>' +
        '<option value="allow-read-only"' + (curPolicy === 'allow-read-only' ? ' selected' : '') + '>' + esc(t('allow-read-only — 仅放行只读', 'allow-read-only — Auto-allow read-only')) + '</option>' +
        '<option value="skip"' + (curPolicy === 'skip' ? ' selected' : '') + '>' + esc(t('skip — 自动跳过', 'skip — Skip gated actions')) + '</option>' +
        (isAdmin || curPolicy === 'allow-all' ? '<option value="allow-all"' + (curPolicy === 'allow-all' ? ' selected' : '') + '>' + esc(t('allow-all — 全部放行（仅管理员）', 'allow-all — Allow all (admin only)')) + '</option>' : '');
      var curCron = existing ? ((existing.schedule && typeof existing.schedule === 'object' ? existing.schedule.cron : '') || existing.cron || '0 9 * * *') : '0 9 * * *';
      var body =
        '<form id="newAutoForm">' +
        '<div class="field-group"><label class="field-label">' + esc(t('任务名称', 'Name')) + '</label><input class="input" id="auName" value="' + esc(existing ? (existing.name || existing.title || '') : '') + '" required /></div>' +
        (!isEdit ? (bots.length > 0 ? '<div class="field-group"><label class="field-label">Bot</label><select class="select" id="auAgent">' + botOpts + '</select></div>' : '<div class="field-group"><label class="field-label">Bot ID</label><input class="input mono" id="auAgent" placeholder="default" required /></div>') : '') +
        '<div class="field-group"><label class="field-label">' + esc(t('Cron 表达式', 'Cron Schedule')) + '</label><input class="input mono" id="auCron" value="' + esc(curCron) + '" required /></div>' +
        '<div class="field-group"><label class="field-label">' + esc(t('无人值守审批策略', 'Unattended Approval Policy')) + '</label><select class="select" id="auUnattendedPolicy">' + policyOpts + '</select><div id="auPolicyHint" style="font-size:11.5px;color:var(--text-muted);margin-top:4px">' + esc(policyDescriptions[curPolicy] || '') + '</div></div>' +
        '<div class="field-group"><label class="field-label">' + esc(t('执行指令 / Prompt', 'Prompt')) + '</label><textarea class="textarea" id="auPrompt" required>' + esc(existing ? (existing.prompt || '') : '') + '</textarea></div>' +
        '<div class="row" style="justify-content:flex-end;margin-top:12px"><button type="submit" class="btn">' + esc(isEdit ? t('保存修改', 'Save Changes') : t('创建定时任务', 'Create Automation')) + '</button></div>' +
        '</form>';
      openModal(isEdit ? t('编辑定时任务', 'Edit Automation') : t('新建定时任务', 'New Automation'), body, function (close) {
        var polEl = document.getElementById('auUnattendedPolicy');
        var hintEl = document.getElementById('auPolicyHint');
        if (polEl && hintEl) {
          polEl.onchange = function () {
            hintEl.textContent = policyDescriptions[polEl.value] || '';
          };
        }
        document.getElementById('newAutoForm').onsubmit = async function (e) {
          e.preventDefault();
          var payload = {
            name: document.getElementById('auName').value.trim(),
            cron: document.getElementById('auCron').value.trim(),
            unattendedPolicy: polEl ? polEl.value : 'ask',
            prompt: document.getElementById('auPrompt').value
          };
          try {
            if (isEdit) {
              await api('/automations/' + encodeURIComponent(existing.id), {
                method: 'PATCH',
                body: JSON.stringify(payload)
              });
              toast(t('定时任务已更新', 'Automation updated'), 'success');
            } else {
              payload.agentId = document.getElementById('auAgent').value.trim();
              await api('/automations', {
                method: 'POST',
                body: JSON.stringify(payload)
              });
              toast(t('定时任务已创建', 'Automation created'), 'success');
            }
            close();
            await loadSkillsAndAutomations();
            render();
          } catch (err) { toast(err.message, 'danger'); }
        };
      });
    }

    var addAutoBtn = document.getElementById('addAutomationBtn');
    if (addAutoBtn) addAutoBtn.onclick = function () { openAutomationModal(null); };

    var auEdits = document.querySelectorAll('[data-auto-edit]');
    for (var ae = 0; ae < auEdits.length; ae++) {
      auEdits[ae].onclick = function () {
        var aid = this.getAttribute('data-auto-edit');
        var target = (state.automations || []).find(function (a) { return a.id === aid; });
        if (target) openAutomationModal(target);
      };
    }

    var auTogs = document.querySelectorAll('[data-auto-toggle]');
    for (var at = 0; at < auTogs.length; at++) {
      auTogs[at].onchange = async function () {
        var aid = this.getAttribute('data-auto-toggle');
        try {
          await api('/automations/' + encodeURIComponent(aid), { method: 'PATCH', body: JSON.stringify({ enabled: this.checked }) });
          toast(this.checked ? t('定时任务已启用', 'Automation enabled') : t('定时任务已暂停', 'Automation paused'), 'success');
        } catch (err) { toast(err.message, 'danger'); }
      };
    }

    var auRuns = document.querySelectorAll('[data-auto-run]');
    for (var ar = 0; ar < auRuns.length; ar++) {
      auRuns[ar].onclick = async function () {
        var aid = this.getAttribute('data-auto-run');
        try {
          await api('/automations/' + encodeURIComponent(aid) + '/run', { method: 'POST', body: '{}' });
          toast(t('已触发执行', 'Automation triggered'), 'success');
          await loadSkillsAndAutomations();
          render();
        } catch (err) { toast(err.message, 'danger'); }
      };
    }

    var auDels = document.querySelectorAll('[data-auto-del]');
    for (var ad = 0; ad < auDels.length; ad++) {
      auDels[ad].onclick = function () {
        var aid = this.getAttribute('data-auto-del');
        confirmModal({
          title: t('删除定时任务', 'Delete Automation'),
          message: t('确定删除该定时任务吗？', 'Delete this automation?'),
          confirmLabel: t('删除', 'Delete'),
          cancelLabel: t('取消', 'Cancel'),
          danger: true,
          onConfirm: async function () {
            try {
              await api('/automations/' + encodeURIComponent(aid), { method: 'DELETE' });
              toast(t('定时任务已删除', 'Automation deleted'), 'success');
              await loadSkillsAndAutomations();
              render();
            } catch (err) { toast(err.message, 'danger'); }
          }
        });
      };
    }
  }

  function bindConnectorEvents() {
    var extTabs = document.querySelectorAll('[data-ext-subtab]');
    for (var et = 0; et < extTabs.length; et++) {
      extTabs[et].onclick = async function () {
        var nextTab = this.getAttribute('data-ext-subtab') || 'connectors';
        state.extSubTab = nextTab;
        if (nextTab === 'plugins' && (!state.pluginCatalog || state.pluginCatalog.length === 0)) {
          await loadPlugins().catch(function () {});
        } else if (nextTab === 'skills') {
          await loadSkillsAndAutomations().catch(function () {});
        }
        render();
      };
    }

    var addMcpBtn = document.getElementById('addCustomMcpBtn');
    if (addMcpBtn) addMcpBtn.onclick = function () { openCustomMcpModal(); };
    var impBtn = document.getElementById('importRokAppBtn');
    if (impBtn) impBtn.onclick = function () { openImportAppModal(); };

    if (state.extSubTab === 'plugins') {
      bindPluginsEvents();
      return;
    }
    if (state.extSubTab === 'skills') {
      bindSkillsAndAutomationsEvents();
      return;
    }

    var searchEl = document.getElementById('connSearchInput');
    if (searchEl) {
      var connComposing = false;
      var updateConnGrid = function () {
        state.connectorSearch = searchEl.value;
        renderPartial('connectorsGridWrap', renderConnectorsGridHtml(), bindConnectorGridItemEvents);
      };
      searchEl.addEventListener('compositionstart', function () { connComposing = true; });
      searchEl.addEventListener('compositionend', function () { connComposing = false; updateConnGrid(); });
      searchEl.oninput = function () {
        if (connComposing) return;
        updateConnGrid();
      };
    }

    var catBtns = document.querySelectorAll('[data-conn-cat]');
    for (var i = 0; i < catBtns.length; i++) {
      catBtns[i].onclick = function () {
        state.connectorCategory = this.getAttribute('data-conn-cat');
        render();
      };
    }

    var cuaSw = document.getElementById('cuaDriverSwitch');
    if (cuaSw) cuaSw.onchange = async function () {
      try {
        await api('/computers/cua/settings', { method: 'PATCH', body: JSON.stringify({ enabled: this.checked }) });
        state.computerControlEnabled = this.checked;
        toast(this.checked ? t('原生电脑控制已启用', 'Computer control enabled') : t('原生电脑控制已暂停', 'Computer control paused'), 'success');
        await loadConnectors();
        render();
      } catch (e) { toast(e.message, 'danger'); }
    };

    var testCua = document.getElementById('testCuaBtn');
    if (testCua) testCua.onclick = async function () {
      try {
        var comps = state.computers || [];
        var target = comps.find(function (c) { return c.connected && c.cuaEnabled; }) || comps[0];
        if (!target) {
          var list = await localApi('/computers');
          toast(t('电脑控制就绪', 'Computer control ready') + ' (' + ((list.computers || []).length) + ' nodes)', 'success');
          return;
        }
        await api('/computers/' + encodeURIComponent(target.id) + '/cua', { method: 'POST', body: JSON.stringify({ action: 'computer_observe' }) });
        toast(t('电脑观测测试成功', 'Computer observe succeeded') + ' (' + target.label + ')', 'success');
      } catch (e) { toast(e.message, 'danger'); }
    };

    bindConnectorGridItemEvents();
  }

  function bindPluginsMarketItemEvents() {
    var instBtns = document.querySelectorAll('[data-plugin-install]');
    for (var j = 0; j < instBtns.length; j++) {
      instBtns[j].onclick = async function () {
        var pid = this.getAttribute('data-plugin-install');
        try {
          await api('/plugins/install', { method: 'POST', body: JSON.stringify({ pluginId: pid }) });
          toast(t('插件已安装: ', 'Installed plugin: ') + pid, 'success');
          await loadPlugins();
          render();
        } catch (err) { toast(err.message, 'danger'); }
      };
    }
  }

  function bindPluginsEvents() {
    var goConnBtn = document.getElementById('pluginsGoConnectorsBtn');
    if (goConnBtn) goConnBtn.onclick = function () {
      state.extSubTab = 'connectors';
      if (typeof navigate === 'function') {
        navigate('connectors');
      } else {
        state.page = 'connectors';
        render();
        if (typeof loadPageData === 'function') loadPageData('connectors');
      }
    };

    var searchEl = document.getElementById('pluginSearchInput');
    if (searchEl) {
      var plugComposing = false;
      var updatePlugGrid = function () {
        state.pluginSearch = searchEl.value;
        renderPartial('pluginsMarketWrap', renderPluginsMarketGridHtml(), bindPluginsMarketItemEvents);
      };
      searchEl.addEventListener('compositionstart', function () { plugComposing = true; });
      searchEl.addEventListener('compositionend', function () { plugComposing = false; updatePlugGrid(); });
      searchEl.oninput = function () {
        if (plugComposing) return;
        updatePlugGrid();
      };
    }

    var catBtns = document.querySelectorAll('[data-plugin-cat]');
    for (var i = 0; i < catBtns.length; i++) {
      catBtns[i].onclick = function () {
        state.pluginCategory = this.getAttribute('data-plugin-cat');
        render();
      };
    }

    bindPluginsMarketItemEvents();

    var inspectBtns = document.querySelectorAll('[data-plugin-inspect]');
    for (var ib = 0; ib < inspectBtns.length; ib++) {
      inspectBtns[ib].onclick = async function () {
        var pid = this.getAttribute('data-plugin-inspect');
        var plugin = (state.plugins || []).find(function (x) { return x.id === pid; });
        if (!plugin) return;
        var usageResp = null;
        try {
          usageResp = await api('/plugins/' + encodeURIComponent(pid) + '/state/usage');
        } catch (_err) {
          usageResp = null;
        }
        var m = plugin.manifest || {};
        var perms = Array.isArray(m.permissions) ? m.permissions : (plugin.capabilities || []);
        var tools = Array.isArray(m.tools) ? m.tools : [];
        var actions = Array.isArray(m.actions) ? m.actions : [];
        var events = Array.isArray(m.events) ? m.events : [];
        var slots = (m.ui && Array.isArray(m.ui.slots)) ? m.ui.slots : [];
        var u = usageResp && usageResp.usage ? usageResp.usage : null;
        var q = u && u.quotas ? u.quotas : null;
        var fmtBytes = function (n) {
          var v = Number(n || 0);
          if (v < 1024) return v + ' B';
          if (v < 1024 * 1024) return (v / 1024).toFixed(1) + ' KiB';
          return (v / (1024 * 1024)).toFixed(2) + ' MiB';
        };
        var body =
          '<div style="display:flex;flex-direction:column;gap:12px;font-size:12.5px">' +
          '<div class="row" style="gap:6px;flex-wrap:wrap">' +
          '<span class="badge">id: ' + esc(plugin.id) + '</span>' +
          '<span class="badge">v' + esc(plugin.version || '1.0.0') + '</span>' +
          '<span class="badge badge-info">apiVersion: ' + esc(String(m.apiVersion || 1)) + '</span>' +
          '<span class="badge">' + esc(plugin.source || 'marketplace') + '</span>' +
          '</div>' +
          '<div><strong style="display:block;margin-bottom:4px">' + esc(t('权限 (Permissions)', 'Permissions')) + '</strong>' +
          (perms.length ? '<div class="row" style="gap:4px;flex-wrap:wrap">' + perms.map(function (pm) { return '<span class="badge">' + esc(pm) + '</span>'; }).join('') + '</div>' : '<span style="color:var(--text-muted)">' + esc(t('无', 'None')) + '</span>') +
          '</div>' +
          '<div><strong style="display:block;margin-bottom:4px">' + esc(t('工具 (Tools)', 'Tools')) + ' (' + tools.length + ')</strong>' +
          (tools.length ? tools.map(function (tl) {
            var roBadge = tl.readOnlyHint === true ? '<span class="badge badge-info">readOnly</span>' : '<span class="badge badge-warning">write/ask</span>';
            var opBadge = tl.handler && tl.handler.op ? '<span class="badge mono">' + esc(tl.handler.op) + '</span>' : '';
            return '<div style="padding:6px 8px;border:1px solid var(--border-subtle);border-radius:6px;margin-bottom:6px"><div class="row" style="gap:6px;flex-wrap:wrap"><strong class="mono">' + esc(tl.name || '') + '</strong>' + roBadge + opBadge + '</div><div style="color:var(--text-secondary);margin-top:2px">' + esc(tl.description || '') + '</div></div>';
          }).join('') : '<span style="color:var(--text-muted)">' + esc(t('无声明工具', 'No declared tools')) + '</span>') +
          '</div>' +
          (actions.length ? '<div><strong style="display:block;margin-bottom:4px">' + esc(t('动作 (Actions)', 'Actions')) + '</strong><div class="row" style="gap:4px;flex-wrap:wrap">' + actions.map(function (ac) { return '<span class="badge mono">' + esc(ac.id || '') + '</span>'; }).join('') + '</div></div>' : '') +
          (events.length ? '<div><strong style="display:block;margin-bottom:4px">' + esc(t('事件 (Events)', 'Events')) + '</strong><div class="row" style="gap:4px;flex-wrap:wrap">' + events.map(function (ev) { return '<span class="badge mono">' + esc(ev) + '</span>'; }).join('') + '</div></div>' : '') +
          (slots.length ? '<div><strong style="display:block;margin-bottom:4px">' + esc(t('UI 插槽 (Slots)', 'UI Slots')) + '</strong><div class="row" style="gap:4px;flex-wrap:wrap">' + slots.map(function (sl) { return '<span class="badge mono">' + esc(sl.slot || sl.id || '') + '</span>'; }).join('') + '</div></div>' : '') +
          '<div style="padding:10px;border:1px solid var(--border-subtle);border-radius:8px;background:var(--bg-subtle)">' +
          '<strong style="display:block;margin-bottom:6px">' + esc(t('plugin_state 状态存储用量', 'plugin_state Usage')) + '</strong>' +
          (u
            ? '<div style="display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px">' +
              '<div><div style="color:var(--text-muted);font-size:11px">' + esc(t('键数', 'Keys')) + '</div><strong>' + esc(String(u.keyCount)) + '</strong>' + (q ? ' <span style="color:var(--text-muted);font-size:11px">/ ' + esc(String(q.maxKeysPerUser)) + '/user</span>' : '') + '</div>' +
              '<div><div style="color:var(--text-muted);font-size:11px">' + esc(t('占用空间', 'Total Bytes')) + '</div><strong>' + esc(fmtBytes(u.totalBytes)) + '</strong>' + (q ? ' <span style="color:var(--text-muted);font-size:11px">/ ' + esc(fmtBytes(q.maxTotalBytesPerUser)) + '/user</span>' : '') + '</div>' +
              '<div><div style="color:var(--text-muted);font-size:11px">' + esc(t('用户数', 'Users')) + '</div><strong>' + esc(String(u.userCount)) + '</strong></div>' +
              '</div>'
            : '<span style="color:var(--text-muted)">' + esc(t('无法读取用量', 'Usage unavailable')) + '</span>') +
          '</div>' +
          '</div>';
        openModal(t('插件详情：', 'Plugin Details: ') + (plugin.name || plugin.id), body);
      };
    }

    var togEls = document.querySelectorAll('[data-plugin-toggle]');
    for (var k = 0; k < togEls.length; k++) {
      togEls[k].onchange = async function () {
        var pid = this.getAttribute('data-plugin-toggle');
        try {
          await api('/plugins/toggle', { method: 'POST', body: JSON.stringify({ pluginId: pid, enabled: this.checked }) });
          toast(this.checked ? t('插件已启用', 'Plugin enabled') : t('插件已停用', 'Plugin disabled'), 'success');
          await loadPlugins();
          render();
        } catch (err) { toast(err.message, 'danger'); }
      };
    }

    var uninstBtns = document.querySelectorAll('[data-plugin-uninstall]');
    for (var u = 0; u < uninstBtns.length; u++) {
      uninstBtns[u].onclick = function () {
        var pid = this.getAttribute('data-plugin-uninstall');
        confirmModal({
          title: t('卸载插件', 'Uninstall Plugin'),
          message: t('确定卸载插件「' + pid + '」吗？', 'Uninstall plugin "' + pid + '"?'),
          confirmLabel: t('卸载', 'Uninstall'),
          cancelLabel: t('取消', 'Cancel'),
          danger: true,
          onConfirm: async function () {
            try {
              await api('/plugins/uninstall', { method: 'POST', body: JSON.stringify({ pluginId: pid }) });
              toast(t('插件已卸载', 'Plugin uninstalled'), 'success');
              await loadPlugins();
              render();
            } catch (err) { toast(err.message, 'danger'); }
          }
        });
      };
    }

    var customBtn = document.getElementById('installCustomPluginBtn');
    if (customBtn) customBtn.onclick = function () { openCustomPluginModal(); };

    var restartBtn = document.getElementById('hostRestartBtn');
    if (restartBtn) restartBtn.onclick = function () {
      confirmModal({
        title: t('重启 Host', 'Restart Host'),
        message: t(
          '重启 Host 会让所有 Bot 短暂断开几秒；正在进行中的对话、已完成的数据与配置都会保留。继续吗？',
          'Restarting the Host briefly disconnects all bots for a few seconds; dialogs, data & config are preserved. Continue?'
        ),
        confirmLabel: t('重启', 'Restart'),
        cancelLabel: t('取消', 'Cancel'),
        onConfirm: function () { void runHostRestartFromPlugins(); }
      });
    };
  }

  async function runHostRestartFromPlugins() {
    var btn = document.getElementById('hostRestartBtn');
    if (btn && btn.disabled) return;
    if (btn) btn.disabled = true;
    try {
      var prevBoot = (state.status && state.status.bootId) || '';
      var rr = await api('/host/restart', { method: 'POST', body: JSON.stringify({}) });
      if (rr && rr.bootId) prevBoot = String(rr.bootId);
      toast(t('Host 正在重启…', 'Host is restarting…'), 'success');
      var sawDrop = false;
      var deadline = Date.now() + 60000;
      while (Date.now() < deadline) {
        await new Promise(function (r) { setTimeout(r, 800); });
        try {
          var hr = await fetch('/health', { cache: 'no-store' });
          if (!hr.ok) { sawDrop = true; continue; }
          var hj = await hr.json().catch(function () { return {}; });
          var nb = hj && hj.bootId ? String(hj.bootId) : '';
          if (prevBoot) {
            // Boot id changed -> the new process is already serving; no need to wait for a failed poll.
            if (nb && nb !== prevBoot) { window.location.reload(); return; }
          } else if (sawDrop) {
            window.location.reload();
            return;
          }
        } catch (pollErr) { sawDrop = true; }
      }
      toast(t('Host 仍在重启，请稍后手动刷新页面。', 'Host still restarting — refresh the page in a moment.'), 'danger');
      if (btn) btn.disabled = false;
    } catch (err) {
      toast((err && err.message) || String(err), 'danger');
      if (btn) btn.disabled = false;
    }
  }

  function openCustomPluginModal() {
    var starter = JSON.stringify({
      id: 'custom-hello-slot',
      name: { zh: '自定义欢迎扩展', en: 'Custom Greeting Plugin' },
      description: { zh: '在聊天顶部展示自定义状态横幅', en: 'Adds a custom banner slot in chat' },
      version: '1.0.0',
      category: 'ui',
      ui: {
        slots: [
          {
            id: 'greeting-badge',
            slot: 'chat.banner',
            title: { zh: '自定义扩展就绪', en: 'Custom Extension Ready' },
            kind: 'badge'
          }
        ]
      }
    }, null, 2);
    var body =
      '<form id="customPluginForm">' +
      '<div class="field-group"><label class="field-label">' + esc(t('选择或粘贴插件 Manifest JSON', 'Upload or paste Plugin Manifest JSON')) + '</label>' +
      '<input type="file" id="cpFilePick" accept=".json,application/json" style="margin-bottom:8px" />' +
      '<textarea class="textarea mono" id="cpJsonText" style="min-height:220px">' + esc(starter) + '</textarea></div>' +
      '<div class="row" style="justify-content:flex-end;margin-top:12px"><button type="submit" class="btn">' + esc(t('安装自定义插件', 'Install Custom Plugin')) + '</button></div>' +
      '</form>';
    openModal(t('安装自定义插件 JSON', 'Install Custom Plugin JSON'), body, function (close) {
      document.getElementById('cpFilePick').onchange = function () {
        var f = this.files && this.files[0];
        if (!f) return;
        var reader = new FileReader();
        reader.onload = function () { document.getElementById('cpJsonText').value = String(reader.result || ''); };
        reader.readAsText(f);
      };
      document.getElementById('customPluginForm').onsubmit = async function (e) {
        e.preventDefault();
        try {
          var parsed = JSON.parse(document.getElementById('cpJsonText').value);
          await api('/plugins/custom', { method: 'POST', body: JSON.stringify({ manifest: parsed }) });
          close();
          toast(t('自定义插件已安装', 'Custom plugin installed'), 'success');
          await loadPlugins();
          render();
        } catch (err) { toast(err.message, 'danger'); }
      };
    });
  }

  function openConnectorConfigModal(cid) {
    var cat = (state.connectorCatalog || []).find(function (c) { return c.id === cid; }) || { id: cid, name: cid, transport: 'http', authType: 'api-key' };
    var inst = (state.connectors || []).find(function (c) { return c.id === cid || c.catalogId === cid; });
    if (inst && (!inst.catalogId || inst.category === 'custom') && (inst.kind === 'mcp-http' || inst.kind === 'mcp-sse' || inst.kind === 'http-api')) {
      openCustomMcpModal(inst);
      return;
    }
    var body =
      '<form id="connCfgForm">' +
      '<div class="field-group"><label class="field-label">' + esc(t('名称', 'Name')) + '</label><input class="input" id="ccName" value="' + esc((inst && inst.name) || cat.name) + '" required /></div>' +
      (cat.transport === 'stdio'
        ? '<div class="field-group"><label class="field-label">' + esc(t('工作目录 / 参数 (JSON 或路径)', 'Root Dir / Path')) + '</label><input class="input mono" id="ccRootDir" value="' + esc((inst && inst.url) || '') + '" placeholder="/workspace" /></div>'
        : '<div class="field-group"><label class="field-label">URL / Endpoint</label><input class="input mono" id="ccUrl" value="' + esc((inst && inst.url) || cat.endpointUrl || '') + '" placeholder="https://mcp.example.com/sse" /></div>') +
      '<div class="field-group"><label class="field-label">' + esc(t('账号标签 / 邮箱 (OAuth 或 PAT)', 'Account Label / Email')) + '</label><input class="input" id="ccAccLabel" placeholder="work@company.com" /></div>' +
      '<div class="field-group"><label class="field-label">' + esc(t('凭据 / Token / API Key', 'Token / API Key')) + '</label><input class="input" id="ccToken" type="password" placeholder="ghp_... / pat_..." /></div>' +
      '<div class="row" style="justify-content:flex-end;margin-top:14px"><button type="submit" class="btn">' + esc(t('保存并启用', 'Save & Enable')) + '</button></div>' +
      '</form>';
    openModal(t('配置连接器: ', 'Configure: ') + cat.name, body, function (close) {
      document.getElementById('connCfgForm').onsubmit = async function (e) {
        e.preventDefault();
        var rootEl = document.getElementById('ccRootDir');
        var urlEl = document.getElementById('ccUrl');
        var token = document.getElementById('ccToken').value.trim();
        var accLabel = document.getElementById('ccAccLabel').value.trim();
        var urlVal = urlEl ? urlEl.value.trim() : (rootEl ? rootEl.value.trim() : '');
        var cfgObj = rootEl ? { rootDir: rootEl.value.trim() } : (urlVal ? { baseUrl: urlVal } : {});
        try {
          await api('/connectors', {
            method: 'POST',
            body: JSON.stringify({
              id: cid,
              catalogId: cid,
              name: document.getElementById('ccName').value.trim(),
              kind: cat.kind || (cat.transport === 'stdio' ? 'mcp-stdio' : (cat.transport || 'oauth')),
              category: cat.category || 'custom',
              enabled: true,
              url: urlVal,
              config: cfgObj
            })
          });
          if (accLabel || token) {
            await api('/connectors/' + encodeURIComponent(cid) + '/accounts', {
              method: 'POST',
              body: JSON.stringify({ label: accLabel || 'default', token: token || 'demo-oauth-token', ...(urlVal ? { baseUrl: urlVal } : {}) })
            }).catch(function () {});
          }
          close();
          toast(t('连接器配置已保存', 'Connector saved'), 'success');
          await loadConnectors();
          render();
        } catch (err) { toast(err.message, 'danger'); }
      };
    });
  }

  function openCustomMcpModal(inst) {
    var existingActions = inst && inst.config && inst.config.httpActions ? JSON.stringify(inst.config.httpActions, null, 2) : '';
    var body =
      '<form id="customMcpForm">' +
      '<div class="field-group"><label class="field-label">' + esc(t('连接器名称', 'Connector Name')) + '</label><input class="input" id="cmName" placeholder="My Internal API / MCP" required /></div>' +
      '<div class="field-group"><label class="field-label">' + esc(t('传输方式', 'Transport')) + '</label><select class="select" id="cmKind"><option value="mcp-http">HTTP / Streamable HTTP (MCP)</option><option value="http-api">Declarative REST (HTTP Actions)</option><option value="mcp-sse">SSE (MCP)</option><option value="mcp-stdio">Stdio (MCP)</option></select></div>' +
      '<div class="field-group"><label class="field-label">' + esc(t('Endpoint / Base URL 或命令', 'Endpoint / Base URL or Command')) + '</label><input class="input mono" id="cmUrl" placeholder="https://gitea.example.com" required /></div>' +
      '<div class="field-group"><label class="field-label">Bearer Token / API Key (' + esc(t('可选', 'Optional')) + ')</label><input class="input" id="cmToken" type="password" /></div>' +
      '<div class="field-group"><label class="field-label">' + esc(t('请求头 (JSON，可选)', 'Headers (JSON, optional)')) + '</label><textarea class="textarea mono" id="cmHeaders" placeholder="{&quot;X-API-Key&quot;: &quot;...&quot;}"></textarea></div>' +
      '<div class="field-group"><label class="field-label">' + esc(t('高级：HTTP 动作 (httpActions JSON，可选)', 'Advanced: HTTP Actions (JSON, optional)')) + '</label><textarea class="textarea mono" id="cmHttpActions" rows="5" placeholder="{&quot;list_items&quot;:{&quot;method&quot;:&quot;GET&quot;,&quot;urlTemplate&quot;:&quot;{{config.baseUrl}}/api/v1/items&quot;,&quot;fields&quot;:[&quot;id&quot;,&quot;title&quot;]}}"></textarea></div>' +
      (inst ? '<p>' + esc(t('凭据和请求头留空时保留原值。更新后请测试连接。', 'Leave credentials and headers blank to keep them. Test the connection after updating.')) + '</p>' : '') +
      '<div class="row" style="justify-content:flex-end;margin-top:14px"><button type="submit" class="btn">' + esc(inst ? t('保存', 'Save') : t('添加连接器', 'Add Connector')) + '</button></div>' +
      '</form>';
    openModal(inst ? t('配置连接器', 'Configure Connector') : t('添加自定义连接器 / MCP', 'Add Custom Connector / MCP'), body, function (close) {
      if (inst) {
        document.getElementById('cmName').value = inst.name;
        document.getElementById('cmKind').value = inst.kind;
        document.getElementById('cmKind').disabled = true;
        document.getElementById('cmUrl').value = inst.url || '';
        document.getElementById('cmHttpActions').value = existingActions;
      }
      document.getElementById('customMcpForm').onsubmit = async function (e) {
        e.preventDefault();
        var name = document.getElementById('cmName').value.trim();
        var kind = document.getElementById('cmKind').value;
        var url = document.getElementById('cmUrl').value.trim();
        var token = document.getElementById('cmToken').value.trim();
        var httpActionsRaw = document.getElementById('cmHttpActions').value.trim();
        try {
          if (!url) throw new Error(t('请填写服务地址或命令', 'Endpoint URL or command is required'));
          var payload = { name: name, kind: kind, url: url };
          if (!inst) Object.assign(payload, { id: (kind === 'http-api' ? 'http-' : 'mcp-') + Date.now().toString(36), category: 'custom', enabled: true });
          if (token) payload.auth = { bearerToken: token };
          var headers = document.getElementById('cmHeaders').value.trim();
          if (headers && kind !== 'mcp-stdio') payload.headers = JSON.parse(headers);
          if (httpActionsRaw && kind !== 'mcp-stdio') payload.httpActions = JSON.parse(httpActionsRaw);
          if (kind === 'http-api') payload.config = { baseUrl: url };
          await api(inst ? '/connectors/' + encodeURIComponent(inst.id) : '/connectors', { method: inst ? 'PATCH' : 'POST', body: JSON.stringify(payload) });
          close();
          toast(inst ? t('连接器配置已保存', 'Connector saved') : t('自定义连接器已添加', 'Custom connector added'), 'success');
          await loadConnectors();
          render();
        } catch (err) { toast(err instanceof SyntaxError ? t('JSON 格式无效', 'Invalid JSON') : err.message, 'danger'); }
      };
    });
  }

  function openImportAppModal() {
    var body =
      '<form id="importAppForm">' +
      '<div class="field-group"><label class="field-label">' + esc(t('选择或粘贴 rokbot-app JSON 包', 'Select or paste rokbot-app JSON')) + '</label>' +
      '<input type="file" id="appFilePick" accept=".json,application/json" style="margin-bottom:8px" />' +
      '<textarea class="textarea" id="appJsonText" placeholder="{&quot;id&quot;:&quot;my-app&quot;,&quot;name&quot;:&quot;My App&quot;,&quot;version&quot;:&quot;1.0.0&quot;,&quot;connectors&quot;:[]}"></textarea></div>' +
      '<div class="row" style="justify-content:flex-end;margin-top:12px"><button type="submit" class="btn">' + esc(t('导入应用包', 'Import Package')) + '</button></div>' +
      '</form>';
    openModal(t('导入 rokbot-app', 'Import rokbot-app'), body, function (close) {
      document.getElementById('appFilePick').onchange = function () {
        var f = this.files && this.files[0];
        if (!f) return;
        var reader = new FileReader();
        reader.onload = function () { document.getElementById('appJsonText').value = String(reader.result || ''); };
        reader.readAsText(f);
      };
      document.getElementById('importAppForm').onsubmit = async function (e) {
        e.preventDefault();
        try {
          var parsed = JSON.parse(document.getElementById('appJsonText').value);
          await api('/connectors/import', { method: 'POST', body: JSON.stringify(parsed) });
          close();
          toast(t('rokbot-app 已导入', 'rokbot-app imported'), 'success');
          await loadConnectors();
          render();
        } catch (err) { toast(err.message, 'danger'); }
      };
    });
  }

`;
