export const ADMIN_UI_OPS_EXECUTION_PAGE_JS = `
  function opsParseDoctorItems(doc) {
    var items = [];
    if (!doc || typeof doc !== 'object') return items;

    if (Array.isArray(doc.checks) && doc.checks.length > 0) {
      for (var i = 0; i < doc.checks.length; i++) {
        var ch = doc.checks[i] || {};
        var st = String(ch.status || (ch.ok === false ? 'error' : (ch.warn ? 'warn' : 'ok'))).toLowerCase();
        var level = (st === 'error' || st === 'fail' || st === 'failed' || ch.ok === false)
          ? 'error'
          : ((st === 'warn' || st === 'warning') ? 'warn' : 'ok');
        items.push({
          level: level,
          label: ch.label || ch.name || ch.id || ('Check #' + (i + 1)),
          detail: ch.detail || ch.message || (ch.ok === false ? t('检查未通过', 'Check failed') : t('正常', 'OK')),
          hint: ch.hint || ''
        });
      }
      return items;
    }

    var mode = doc.mode || (state.execBoxDraft && state.execBoxDraft.mode) || 'unknown';
    if (doc.error) {
      items.push({
        level: 'error',
        label: t('运行环境连接异常', 'Runtime Check Failed'),
        detail: String(doc.error),
        hint: mode === 'remote'
          ? t('请检查 boxd 服务是否在线、URL 与 Token 是否正确，或切换至宿主模式 (host)', 'Verify boxd service, URL & Token, or switch to host mode.')
          : t('请查看上方配置参数后重新运行自检', 'Review the configuration on the left and retry.')
      });
    }

    if (mode === 'none') {
      items.push({
        level: 'ok',
        label: t('无 Box 轻量模式 (none)', 'No-Box Mode (none)'),
        detail: doc.message || t('已关闭云电脑执行工具，仅保留对话与 MCP 连接器', 'Cloud computer tools disabled; chat & MCP connectors active.'),
        hint: t('如需终端/文件或桌面操作能力，可随时切换至宿主模式 (host) 或远程 boxd', 'Switch to host or remote mode to enable terminal/file/GUI tools.')
      });
      return items;
    }

    if (mode === 'host') {
      items.push({
        level: doc.ok === false ? 'error' : 'ok',
        label: t('宿主运行环境', 'Host Runtime'),
        detail: (doc.hostname ? doc.hostname + ' · ' : '') + (doc.os || '-') + ' / ' + (doc.arch || '-') + (doc.cpus ? (' · ' + doc.cpus + ' vCPU') : ''),
        hint: doc.memoryTotalBytes ? (t('内存可用 ', 'Free RAM ') + opsFmtBytes(doc.memoryFreeBytes) + ' / ' + opsFmtBytes(doc.memoryTotalBytes)) : ''
      });
      items.push({
        level: doc.workspaceRoot ? 'ok' : 'warn',
        label: t('工作目录与授权范围', 'Workspace & Allowed Roots'),
        detail: doc.workspaceRoot || t('未设置工作目录', 'Workspace root not set'),
        hint: Array.isArray(doc.allowedRoots) && doc.allowedRoots.length > 0
          ? (t('额外允许目录: ', 'Extra roots: ') + doc.allowedRoots.join(', '))
          : t('未配置额外允许目录，仅限工作目录内读写', 'Restricted to workspace directory only.')
      });
      items.push({
        level: doc.fullFs ? 'warn' : 'ok',
        label: t('完整文件系统权限', 'Full Filesystem Access'),
        detail: doc.fullFs ? t('已开启（高风险）', 'Enabled (high risk)') : t('已关闭（推荐）', 'Disabled (recommended)'),
        hint: doc.fullFs
          ? t('Bot 可读写整台部署机文件，仅建议个人可信环境使用', 'Bot can access the entire host filesystem; use only in trusted personal environments.')
          : t('文件访问受沙箱目录保护', 'File operations stay within allowed roots.')
      });
      var gui = doc.gui;
      var guiAvail = gui && (gui.available === true || gui.enabled === true || gui.ok === true);
      var guiDesc = typeof gui === 'object' && gui !== null
        ? (gui.reason || gui.backend || gui.status || (guiAvail ? t('桌面工具可用', 'GUI tools available') : t('未检测到桌面控制能力', 'GUI tools unavailable')))
        : (guiAvail ? t('可用', 'Available') : t('不可用', 'Unavailable'));
      items.push({
        level: guiAvail ? 'ok' : 'warn',
        label: t('桌面 GUI 工具能力', 'Host GUI Capability'),
        detail: String(guiDesc),
        hint: doc.vncAvailable ? t('VNC 会话已就绪', 'VNC available') : t('可选：在左侧填写宿主 VNC 地址以支持实时画面预览', 'Optional: configure Host VNC URL for live viewer.')
      });
      if (doc.timezone) {
        items.push({
          level: 'ok',
          label: t('时区配置', 'Timezone'),
          detail: String(doc.timezone),
          hint: ''
        });
      }
      return items;
    }

    if (mode === 'local' || mode === 'remote') {
      items.push({
        level: doc.ok ? 'ok' : 'error',
        label: mode === 'local' ? t('本机 Box 连通性', 'Local Box Health') : t('执行节点 boxd 连通性', 'Box Node Health'),
        detail: doc.ok ? t('健康检查通过', 'Health check passed') : (doc.error || t('无法连接 boxd 服务', 'Cannot reach boxd')),
        hint: doc.health && typeof doc.health === 'object'
          ? (doc.health.version ? ('boxd v' + doc.health.version) : (doc.health.status ? ('status: ' + doc.health.status) : ''))
          : ''
      });
      if (doc.vncOrigin) {
        items.push({
          level: 'ok',
          label: t('noVNC 桌面预览网关', 'noVNC Desktop Origin'),
          detail: String(doc.vncOrigin),
          hint: ''
        });
      } else if (doc.ok) {
        items.push({
          level: 'warn',
          label: t('noVNC 桌面预览网关', 'noVNC Desktop Origin'),
          detail: t('未配置 VNC 地址', 'No VNC URL configured'),
          hint: t('如需在客户端实时观看云电脑画面，请填写 noVNC Desktop URL', 'Fill in noVNC Desktop URL to enable live screen view.')
        });
      }
    }

    if (items.length === 0) {
      items.push({
        level: doc.ok === false ? 'error' : 'ok',
        label: t('自检结果', 'Doctor Result'),
        detail: doc.message || (doc.ok === false ? t('发现异常，请展开原始 JSON 排查', 'Issue detected; expand raw JSON below.') : t('运行正常', 'Healthy')),
        hint: ''
      });
    }
    return items;
  }

  function opsOpenVncViewer(agentId, slot) {
    var safeAgent = agentId || 'main';
    var safeSlot = slot === 'fork' ? 'fork' : 'desktop';
    var baseWeb = (state.sessionMeta && state.sessionMeta.webLoginUrl)
      ? state.sessionMeta.webLoginUrl.replace(/\\/login\\/?$/, '')
      : '/web';
    var directUrl = baseWeb + '/?agent=' + encodeURIComponent(safeAgent) + '&view=screen&slot=' + encodeURIComponent(safeSlot);
    api('/agents/' + encodeURIComponent(safeAgent) + '/vnc-ticket', {
      method: 'POST',
      body: JSON.stringify({ slot: safeSlot })
    }).then(function (r) {
      var target = (r && (r.viewerUrl || r.url || r.vncUrl)) || directUrl;
      window.open(target, '_blank', 'noopener');
      toast(t('已打开 VNC 画面', 'Opened VNC viewer'), 'success');
    }).catch(function () {
      window.open(directUrl, '_blank', 'noopener');
      toast(t('已在新窗口打开工作区屏幕视图', 'Opened workspace screen view'), 'success');
    });
  }

  /* ========================== 1. EXECUTION ENVIRONMENT PAGE ========================== */
  async function loadExecution() {
    opsEnsureState();
    var res = await Promise.all([
      api('/box/config').catch(function () { return null; }),
      api('/boxes').catch(function () { return null; }),
      api('/agents').catch(function () { return { agents: [] }; }),
      api('/users').catch(function () { return { users: [] }; }),
      api('/diagnostics').catch(function () { return null; }),
      api('/computers').catch(function () { return localApi('/computers').catch(function () { return { computers: [] }; }); }),
      api('/vnc/viewer').catch(function () { return { viewers: [] }; }),
      api('/acp/agents').catch(function () { return { agents: [], presets: [] }; }),
      api('/acp/runs?limit=50').catch(function () { return { runs: [] }; }),
      api('/secrets').catch(function () { return { secrets: [] }; })
    ]);
    state.boxConfig = res[0] || null;
    if (res[1]) {
      state.boxRegistry = res[1];
      state.tenantBoxPolicy = res[1].tenantBoxPolicy || null;
    }
    state.agents = (res[2] && res[2].agents) || [];
    state.users = (res[3] && res[3].users) || [];
    if (res[4]) state.diagnostics = res[4];
    state.computers = (res[5] && res[5].computers) || [];
    state.vncViewers = (res[6] && (res[6].viewers || res[6].sessions)) || [];
    state.acpAgents = (res[7] && res[7].agents) || [];
    state.acpPresets = (res[7] && res[7].presets) || [];
    state.acpRuns = (res[8] && res[8].runs) || [];
    state.vaultSecrets = (res[9] && res[9].secrets) || [];
    if (!state.execBoxDraft) {
      state.execBoxDraft = opsBuildBoxDraft(state.boxConfig, state.diagnostics);
    }
  }

  function renderExecutionDoctorCard() {
    var doc = state.boxDoctor;
    if (!doc) {
      return (
        '<div class="card" id="boxDoctorCard" style="display:flex;flex-direction:column;justify-content:center;align-items:flex-start;min-height:240px">' +
        '<div class="row" style="gap:8px;margin-bottom:8px">' + opsSvgIcon('info', 'var(--blue-accent)', 18) + '<strong style="font-size:15px">' + t('健康自检报告', 'Box Doctor Report') + '</strong></div>' +
        '<p style="margin:0 0 14px;font-size:13px;color:var(--text-secondary)">' + t('点击右上角「运行自检」检查当前执行环境连通性、权限边界、桌面 GUI 能力与 VNC 可用性。', 'Click Run Doctor to inspect connectivity, filesystem boundaries, GUI capabilities & VNC status.') + '</p>' +
        '<button type="button" class="btn btn-secondary btn-sm" id="doctorEmptyRunBtn">' + t('立即运行自检', 'Run Doctor Now') + '</button>' +
        '</div>'
      );
    }

    var allOk = doc.ok !== false && !doc.error;
    var items = opsParseDoctorItems(doc);
    var rowsHtml = items.map(function (it) {
      var ic = it.level === 'error'
        ? opsSvgIcon('error', 'var(--danger)', 18)
        : (it.level === 'warn' ? opsSvgIcon('warn', 'var(--warning)', 18) : opsSvgIcon('check', 'var(--success)', 18));
      var bg = it.level === 'error'
        ? 'var(--danger-bg)'
        : (it.level === 'warn' ? 'var(--warning-bg)' : 'var(--bg-surface-2)');
      return (
        '<div class="doctor-row" style="display:flex;align-items:flex-start;gap:10px;padding:10px 12px;border-radius:12px;background:' + bg + ';border:1px solid var(--border-subtle)">' +
        '<div style="margin-top:2px">' + ic + '</div>' +
        '<div style="min-width:0;flex:1">' +
        '<div style="font-size:13px;font-weight:600;color:var(--text-primary)">' + esc(it.label) + '</div>' +
        '<div style="font-size:12.5px;color:var(--text-secondary);margin-top:2px;word-break:break-word">' + esc(it.detail) + '</div>' +
        (it.hint ? '<div style="font-size:11.5px;color:var(--text-muted);margin-top:4px">' + esc(it.hint) + '</div>' : '') +
        '</div>' +
        '</div>'
      );
    }).join('');

    return (
      '<div class="card" id="boxDoctorCard">' +
      '<div class="row" style="justify-content:space-between;align-items:center;margin-bottom:12px">' +
      '<div class="row" style="gap:8px">' +
      '<strong style="font-size:15px">' + t('健康自检报告', 'Box Doctor Report') + '</strong>' +
      (allOk
        ? '<span class="badge badge-success">' + t('通过', 'Healthy') + '</span>'
        : '<span class="badge badge-danger">' + t('存在异常', 'Attention') + '</span>') +
      '</div>' +
      '<span class="badge">' + esc(String(doc.mode || (state.execBoxDraft && state.execBoxDraft.mode) || '-')) + '</span>' +
      '</div>' +
      '<div class="doctor-list" style="display:flex;flex-direction:column;gap:8px">' + rowsHtml + '</div>' +
      '<div style="margin-top:12px">' +
      '<button type="button" class="rok-collapse-btn" style="width:auto;gap:6px;font-size:12px;color:var(--text-secondary)" data-rok-collapse-toggle="boxDoctorRawJsonBody" aria-expanded="false">' +
      '<span>' + t('查看原始 JSON 诊断输出', 'Inspect raw JSON output') + '</span>' +
      '<span class="rok-collapse-chev">' + CHEV_SVG + '</span>' +
      '</button>' +
      '<pre class="mono hidden" id="boxDoctorRawJsonBody" style="margin:8px 0 0;padding:10px;border-radius:10px;background:var(--bg-surface-2);border:1px solid var(--border-subtle);font-size:11.5px;overflow:auto;max-height:200px">' + esc(JSON.stringify(doc, null, 2)) + '</pre>' +
      '</div>' +
      '</div>'
    );
  }

  function renderExecutionPage() {
    opsEnsureState();
    var bc = (state.boxConfig && state.boxConfig.config) || {};
    var bRt = (state.boxConfig && state.boxConfig.runtime) || {};
    var reg = state.boxRegistry || { boxes: [], bindings: {}, userBoxes: {}, defaultBoxId: null };
    var regBoxes = reg.boxes || [];
    var botBindings = reg.bindings || {};
    var botWorkspaceDirs = reg.botWorkspaceDirs || {};
    var savedIsolation = bc.hostWorkspaceIsolation === 'isolated' ? 'isolated' : 'shared';
    var savedHostWs = bc.hostWorkspaceDir || '';
    var defaultBoxId = reg.defaultBoxId || (regBoxes[0] && regBoxes[0].id) || null;
    var defaultBoxObj = regBoxes.find(function (b) { return b.id === defaultBoxId; }) || null;
    var policy = state.tenantBoxPolicy || reg.tenantBoxPolicy || { mode: 'shared' };
    var savedMode = (state.boxConfig && state.boxConfig.mode) || bc.mode || (state.diagnostics && state.diagnostics.boxMode) || 'local';
    if (!state.execBoxDraft) {
      state.execBoxDraft = opsBuildBoxDraft(state.boxConfig, state.diagnostics);
    }
    var draft = state.execBoxDraft;
    var activeMode = draft.mode || 'local';
    var isBoxModeCard = activeMode === 'local' || activeMode === 'remote';
    var isSavedBoxMode = savedMode === 'local' || savedMode === 'remote';

    var modes = [
      {
        id: 'local',
        icon: 'box-remote',
        title: t('本机 / 容器 Box (local)', 'Local / Container Box'),
        badge: t('默认', 'Default'),
        selected: isBoxModeCard,
        isSaved: isSavedBoxMode,
        desc: t('使用本机内置 Docker Box（rokbot-box-native），并支持同时注册远程节点与 Instabox 云电脑', 'Uses the co-deployed local Docker Box and supports multiple remote nodes & Instabox cloud desktops')
      },
      {
        id: 'host',
        icon: 'box-host',
        title: t('宿主模式 (host)', 'Host Mode (host)'),
        badge: '',
        selected: activeMode === 'host',
        isSaved: savedMode === 'host',
        desc: t('部署机直接作为工作环境，支持终端、文件与可选 VNC 桌面', 'Run directly on deployment host with terminal, files & optional VNC') + (bRt.hostname ? (' · ' + bRt.hostname) : '')
      },
      {
        id: 'none',
        icon: 'box-none',
        title: t('无 Box 模式 (none)', 'No-Box Mode (none)'),
        badge: '',
        selected: activeMode === 'none',
        isSaved: savedMode === 'none',
        desc: t('纯对话与 MCP 连接器，零额外容器与权限，最轻量', 'Pure chat & MCP connectors with zero containers or extra permissions')
      }
    ];

    var modeCardsHtml = modes.map(function (m) {
      var selected = m.selected;
      var isSaved = m.isSaved;
      return (
        '<button type="button" class="mode-card' + (selected ? ' selected active' : '') + '" data-select-box-mode="' + m.id + '" ' +
        'style="text-align:left;cursor:pointer;padding:16px;border-radius:16px;border:' + (selected ? '2px solid var(--accent)' : '1px solid var(--border)') + ';background:' + (selected ? 'var(--bg-card)' : 'var(--bg-surface-2)') + ';display:flex;flex-direction:column;gap:8px;transition:border-color 140ms ease,background-color 140ms ease;box-shadow:' + (selected ? '0 6px 20px var(--shadow-ambient)' : 'none') + '">' +
        '<div class="row" style="justify-content:space-between;width:100%;align-items:center">' +
        '<span class="icon-tile" style="width:34px;height:34px;background:' + (selected ? 'var(--accent)' : 'var(--bg-card)') + ';color:' + (selected ? 'var(--accent-text)' : 'var(--text-primary)') + '">' + opsSvgIcon(m.icon, '', 17) + '</span>' +
        '<div class="row" style="gap:6px">' +
        (m.badge ? '<span class="badge badge-success">' + m.badge + '</span>' : '') +
        (isSaved ? '<span class="badge badge-info">' + t('当前生效', 'Active') + '</span>' : '') +
        '</div>' +
        '</div>' +
        '<div style="font-size:14.5px;font-weight:700;color:var(--text-primary)">' + m.title + '</div>' +
        '<div style="font-size:12.5px;line-height:1.45;color:var(--text-secondary);overflow-wrap:anywhere">' + esc(m.desc) + '</div>' +
        '</button>'
      );
    }).join('');

    var configFormHtml = '';
    if (activeMode === 'host') {
      var calloutBg = draft.hostFullFs ? 'var(--danger-bg)' : 'var(--warning-bg)';
      var calloutBorder = draft.hostFullFs ? 'rgba(220,38,38,0.35)' : 'rgba(217,119,6,0.35)';
      var calloutColor = draft.hostFullFs ? 'var(--danger)' : 'var(--warning)';
      configFormHtml =
        '<div class="card" id="boxHostFields">' +
        '<div style="font-size:15px;font-weight:600;margin-bottom:4px">' + t('宿主模式配置', 'Host Mode Configuration') + '</div>' +
        '<div style="font-size:12.5px;color:var(--text-secondary);margin-bottom:14px">' + t('配置部署机的工作区边界、桌面能力与文件系统权限上限', 'Configure host workspace boundaries, GUI capabilities & filesystem ceiling') + '</div>' +
        '<div class="field-group"><label class="field-label">' + t('宿主工作目录', 'Host Workspace Dir') + '</label><input class="input mono" id="boxHostWorkspace" value="' + esc(draft.hostWorkspaceDir || '') + '" placeholder="./.data/host-workspace" /></div>' +
        '<div class="field-group"><label class="field-label">' + t('允许访问的额外目录（冒号分隔）', 'Allowed Extra Roots (colon-separated)') + '</label><input class="input mono" id="boxHostRoots" value="' + esc(draft.hostAllowedRoots || '') + '" placeholder="/path/to/projects:/tmp" /></div>' +
        '<div class="field-group"><label class="field-label">' + t('可选宿主 VNC 地址', 'Optional Host VNC URL') + '</label><input class="input mono" id="boxHostVncUrl" value="' + esc(draft.hostVncUrl || '') + '" placeholder="http://127.0.0.1:6080" /></div>' +
        '<div class="grid-2">' +
        '<div class="field-group"><label class="field-label">' + t('VNC 用户名（可选，macOS ARD 需填系统账号）', 'VNC Username (optional, macOS ARD account)') + '</label><input class="input mono" id="boxHostVncUsername" value="' + esc(draft.hostVncUsername || '') + '" placeholder="username" /></div>' +
        '<div class="field-group"><label class="field-label">' + t('VNC 密码（服务端自动代登免弹窗；留空保持不变）', 'VNC Password (auto-auth, leave blank to keep)') + '</label><input class="input mono" type="password" id="boxHostVncPassword" value="' + esc(draft.hostVncPassword || '') + '" placeholder="' + (draft.hasHostVncPassword ? '••••••••' : '') + '" /></div>' +
        '</div>' +
        '<div style="font-size:11.5px;color:var(--text-muted);line-height:1.5;margin:-4px 0 10px;padding:8px 10px;border-radius:10px;background:var(--bg-muted,rgba(128,128,128,0.08))">' +
        t('建议将 websockify / noVNC 仅绑定本机回环：<code>websockify --web &lt;novnc&gt; 127.0.0.1:6080 127.0.0.1:5900</code>（macOS 屏幕共享 / Linux x11vnc）。填写上方凭据后，Host 服务端会自动完成 ARD / VncAuth 鉴权，客户端打开即直连桌面且密码永不下发到浏览器。', 'Bind websockify / noVNC to loopback only: <code>websockify --web &lt;novnc&gt; 127.0.0.1:6080 127.0.0.1:5900</code> (macOS Screen Sharing / Linux x11vnc). When credentials are set above, the Host authenticates ARD / VncAuth server-side so browsers connect passwordlessly without ever receiving the password.') +
        '</div>' +
        '<div style="display:flex;flex-direction:column;gap:12px;margin-top:6px;padding-top:12px;border-top:1px solid var(--border-subtle)">' +
        '<div class="row" style="justify-content:space-between;flex-wrap:nowrap"><div><div style="font-size:13px;font-weight:600">' + t('按 Bot 隔离宿主工作目录 (isolated)', 'Per-Bot Workspace Isolation (isolated)') + '</div><div style="font-size:11.5px;color:var(--text-muted)">' + t('开启后每个 Bot 默认隔离到 &lt;hostWorkspaceDir&gt;/&lt;botId&gt;，不再放行全局额外根目录（除非为该 Bot 显式指定覆盖目录）', 'When enabled, each Bot defaults to &lt;hostWorkspaceDir&gt;/&lt;botId&gt; and global extra roots are no longer shared unless overridden per Bot') + '</div></div>' + switchHtml('boxHostWorkspaceIsolation', draft.hostWorkspaceIsolation === 'isolated') + '</div>' +
        '<div class="row" style="justify-content:space-between;flex-wrap:nowrap"><div><div style="font-size:13px;font-weight:600">' + t('启用宿主桌面 GUI 工具', 'Enable Host GUI Tools') + '</div><div style="font-size:11.5px;color:var(--text-muted)">' + t('允许具备桌面权限的 Bot 操作屏幕与键鼠（若宿主机支持）', 'Allow bots to control host desktop GUI when supported') + '</div></div>' + switchHtml('boxHostGuiEnabled', Boolean(draft.hostGuiEnabled)) + '</div>' +
        '<div class="row" style="justify-content:space-between;flex-wrap:nowrap"><div><div style="font-size:13px;font-weight:600">' + t('允许访问部署机完整文件系统', 'Allow Full Host Filesystem Access') + '</div><div style="font-size:11.5px;color:var(--text-muted)">' + t('解除工作目录与额外目录沙箱限制', 'Bypass workspace & extra-root directory jail') + '</div></div>' + switchHtml('boxHostFullFs', Boolean(draft.hostFullFs)) + '</div>' +
        '</div>' +
        '<div class="danger-callout" style="margin-top:14px;display:flex;align-items:flex-start;gap:9px;padding:11px 13px;border-radius:12px;background:' + calloutBg + ';border:1px solid ' + calloutBorder + ';color:' + calloutColor + ';font-size:12.5px;line-height:1.45">' +
        opsSvgIcon('warn', calloutColor, 17) +
        '<span>' + ((draft.hostFullFs && draft.hostWorkspaceIsolation === 'isolated')
          ? t('高危权限提示：已同时开启完整文件系统访问与工作目录隔离。每个 Bot 的 workspaceRoot 与 /workspace 仍会映射到各自隔离目录，但完整文件系统访问会绕过目录沙箱拦截（敏感系统路径与 Host 数据库仍受保护），仅建议个人可信环境使用。', 'High-risk permission notice: full host filesystem access is enabled alongside workspace isolation. Each Bot workspaceRoot and /workspace still map to its isolated folder, while full-FS bypasses the directory sandbox jail (protected system paths and Host DB remain blocked). Use only in trusted personal environments.')
          : t('高危权限提示：开启后 Bot 可读写整台部署机文件，仅建议个人可信环境使用。', 'High-risk permission notice: when enabled, bots can read and write the entire host filesystem. Use only in trusted personal environments.')) + '</span>' +
        '</div>' +
        '</div>';
    } else if (isBoxModeCard) {
      configFormHtml =
        '<div class="card" id="boxRemoteFields">' +
        '<div style="font-size:15px;font-weight:600;margin-bottom:4px">' + t('本机 Box 连接参数', 'Local Box Connection') + '</div>' +
        '<div style="font-size:12.5px;color:var(--text-secondary);margin-bottom:14px">' + t('配置默认本机 boxd 容器与 noVNC 画面网关；额外云电脑与远程节点请在下方「已注册 Box」管理', 'Default co-deployed boxd & noVNC endpoints. Register extra Instabox or remote nodes below.') + '</div>' +
        '<div class="field-group"><label class="field-label">' + t('boxd Exec URL', 'boxd Exec URL') + '</label><input class="input mono" id="boxRemoteExecUrl" value="' + esc(draft.remoteExecUrl || '') + '" placeholder="http://box-native:1337" /></div>' +
        '<div class="field-group"><label class="field-label">' + t('boxd Window URL', 'boxd Window URL') + '</label><input class="input mono" id="boxRemoteWindowUrl" value="' + esc(draft.remoteWindowUrl || '') + '" placeholder="http://box-native:1339" /></div>' +
        '<div class="grid-2">' +
        '<div class="field-group"><label class="field-label">' + t('noVNC Fork URL', 'noVNC Fork URL') + '</label><input class="input mono" id="boxRemoteVncUrl" value="' + esc(draft.remoteVncUrl || '') + '" placeholder="http://box-native:6081" /></div>' +
        '<div class="field-group"><label class="field-label">' + t('noVNC Desktop URL', 'noVNC Desktop URL') + '</label><input class="input mono" id="boxRemoteDesktopVncUrl" value="' + esc(draft.remoteDesktopVncUrl || '') + '" placeholder="http://box-native:6080" /></div>' +
        '</div>' +
        '<div class="field-group" style="margin-bottom:0"><label class="field-label">' + t('boxd Token（留空保持不变）', 'boxd Token (leave blank to keep)') + '</label><input class="input mono" type="password" id="boxRemoteToken" value="' + esc(draft.remoteToken || '') + '" placeholder="' + (draft.hasRemoteToken ? '••••••••' : 'BOXD_TOKEN') + '" /></div>' +
        '<div class="row" style="justify-content:space-between;align-items:center;margin-top:12px;padding-top:12px;border-top:1px solid var(--border-subtle);gap:8px;flex-wrap:wrap">' +
        '<div style="min-width:0">' +
        '<div style="font-size:12.5px;font-weight:600">' + t('Box 镜像更新', 'Box Image Updates') + ((state.updatesOverview && state.updatesOverview.box && state.updatesOverview.box.updateAvailable) ? ' <span class="badge badge-info">' + t('可更新', 'Update available') + '</span>' : '') + '</div>' +
        '<div class="mono" style="font-size:11px;color:var(--text-muted)">' + esc((state.updatesOverview && state.updatesOverview.box && (state.updatesOverview.box.currentImage || state.updatesOverview.box.configuredImage)) || t('点击检查上游镜像变更', 'Click to check upstream image')) + '</div>' +
        '</div>' +
        '<button type="button" class="btn btn-secondary btn-xs" id="execOpenBoxUpdateBtn">' + t('检查 / 更新 Box 镜像', 'Check / Update Box') + '</button>' +
        '</div>' +
        '</div>';
    } else {
      configFormHtml =
        '<div class="card" id="boxNoneFields" style="display:flex;flex-direction:column;justify-content:center;gap:12px">' +
        '<div class="row" style="gap:10px">' +
        '<span class="icon-tile" style="background:var(--info-bg);color:var(--blue-accent)">' + opsSvgIcon('box-none', '', 18) + '</span>' +
        '<div><div style="font-size:15px;font-weight:600">' + t('轻量无容器模式 (none)', 'Lightweight No-Box Mode (none)') + '</div><div style="font-size:12.5px;color:var(--text-secondary)">' + t('不挂载云电脑，不赋予宿主机终端或文件读写能力', 'No cloud sandbox attached; zero host shell or file permissions') + '</div></div>' +
        '</div>' +
        '<p style="margin:0;font-size:13px;color:var(--text-secondary);line-height:1.55">' + t('该模式下 Bot 仍可正常进行对话、调用模型路由、使用内置知识与 MCP 连接器工具（如 GitHub、Notion、飞书、SQLite MCP 等）。适合只需纯问答或 SaaS 办公自动化的低权限部署。', 'In this mode, Bots keep full chat, model routing & MCP connector capabilities (GitHub, Notion, Feishu, etc.) with minimal attack surface.') + '</p>' +
        '<div><button type="button" class="btn btn-secondary btn-sm" id="execGoConnectorsBtn">' + t('前往 MCP 连接器', 'Open MCP Connectors') + '</button></div>' +
        '</div>';
    }

    /* ----- Registered Boxes List ----- */
    var regRowsHtml = regBoxes.map(function (bx) {
      return (
        '<div class="box-reg-item">' +
        '<div class="box-reg-main">' +
        '<span class="icon-tile" style="width:34px;height:34px;background:var(--bg-surface-2);color:var(--text-primary);flex-shrink:0">' + opsSvgIcon(bx.kind === 'local' ? 'box-host' : 'box-remote', '', 17) + '</span>' +
        '<div style="min-width:0;flex:1">' +
        '<div class="box-reg-title">' +
        '<span>' + esc(bx.name) + '</span>' +
        '<span class="badge">' + esc(opsBoxKindLabel(bx.kind)) + '</span>' +
        (bx.builtin ? '<span class="badge">' + t('本机内置', 'Built-in') + '</span>' : '') +
        (bx.isDefault ? '<span class="badge badge-info">' + t('全局默认', 'Default') + '</span>' : '') +
        opsBoxStatusBadgeHtml(bx.status) +
        '</div>' +
        '<div class="box-reg-meta mono" data-private>' + esc(bx.id) + ' · ' + esc(opsBoxTargetText(bx)) + (bx.hasEdgeCookie ? ' · Edge Cookie' : '') + '</div>' +
        (bx.lastError ? '<div class="box-reg-err">' + esc(bx.lastError) + '</div>' : '') +
        '</div>' +
        '</div>' +
        '<div class="box-reg-actions">' +
        '<button type="button" class="btn btn-secondary btn-xs" data-test-box-id="' + esc(bx.id) + '">' + t('测试连接', 'Test') + '</button>' +
        (!bx.isDefault && bx.enabled !== false ? '<button type="button" class="btn btn-secondary btn-xs" data-default-box-id="' + esc(bx.id) + '">' + t('设为默认', 'Set Default') + '</button>' : '') +
        '<button type="button" class="btn btn-secondary btn-xs" data-edit-box-id="' + esc(bx.id) + '">' + t('编辑', 'Edit') + '</button>' +
        (!bx.builtin ? '<button type="button" class="btn btn-danger btn-xs" data-del-box-id="' + esc(bx.id) + '">' + t('删除', 'Delete') + '</button>' : '') +
        '</div>' +
        '</div>'
      );
    }).join('');

    var defaultBoxOptionsHtml = regBoxes.filter(function (b) { return b.enabled !== false; }).map(function (b) {
      return '<option value="' + esc(b.id) + '"' + (b.id === defaultBoxId ? ' selected' : '') + '>' + esc(b.name + ' · ' + opsBoxKindLabel(b.kind)) + '</option>';
    }).join('');

    /* ----- Instabox One-Click Onboarding ----- */
    var ibResult = state.instaboxResult;
    var ibMachines = state.instaboxMachines || [];
    var ibBotOpts = '<option value="">' + t('不自动绑定', 'Do not bind') + '</option>' +
      (state.agents || []).map(function (a) { return '<option value="' + esc(a.id) + '">' + esc(a.name || a.id) + '</option>'; }).join('');
    var ibUserOpts = '<option value="">' + t('不自动分配', 'Do not assign') + '</option>' +
      (state.users || []).map(function (u) { return '<option value="' + esc(u.id) + '">' + esc(u.displayName || u.username) + ' (@' + esc(u.username) + ')</option>'; }).join('');
    var ibMachineListHtml = ibMachines.length > 0
      ? '<div style="margin-top:8px;display:flex;gap:6px;flex-wrap:wrap">' + ibMachines.map(function (m) {
          return '<button type="button" class="btn btn-secondary btn-xs" data-pick-ib-machine="' + esc(m.id) + '">' + esc((m.name || m.id) + ' (' + (m.state || 'unknown') + ')') + '</button>';
        }).join('') + '</div>'
      : '';
    var ibResultHtml = ibResult
      ? '<div style="margin-top:12px;padding:12px;border-radius:12px;background:var(--bg-surface-2);border:1px solid var(--border-subtle);font-size:12.5px">' +
        '<div class="row" style="gap:8px;margin-bottom:4px">' + opsSvgIcon(ibResult.ok ? 'check' : 'warn', ibResult.ok ? 'var(--success)' : 'var(--warning)', 16) +
        '<strong>' + esc((ibResult.machine && ibResult.machine.name) || 'Instabox') + ' (' + esc((ibResult.machine && ibResult.machine.id) || '-') + ')</strong>' +
        '<span class="badge ' + (ibResult.ok ? 'badge-success' : 'badge-warning') + '">' + (ibResult.ok ? t('已接入并就绪', 'Connected & Ready') : t('已注册等待就绪', 'Registered (pending)')) + '</span></div>' +
        '<div class="mono" style="color:var(--text-secondary)" data-private>' + esc(ibResult.endpoint || '-') + ' · ' + (ibResult.desktopReady ? t('桌面画面可用', 'Desktop Ready') : t('无桌面流', 'No Desktop Stream')) + '</div>' +
        '</div>'
      : '';

    /* ----- Per-Bot Box Assignment ----- */
    var botRowsHtml = (state.agents || []).map(function (ag) {
      var boundVal = botBindings[ag.id] || 'default';
      var wsOverride = botWorkspaceDirs[ag.id] || '';
      var usesHost = boundVal === 'host' || (boundVal === 'default' && savedMode === 'host');
      var effHint = boundVal === 'none'
        ? t('不使用 Box（禁止执行命令/文件/桌面）', 'No Box (tools disabled)')
        : (boundVal === 'host'
          ? t('单独指定：宿主机直跑', 'Dedicated: Host Direct')
          : (boundVal === 'default'
            ? t('跟随用户 / 全局默认：', 'Follow user / default: ') + ((defaultBoxObj && defaultBoxObj.name) || t('未设置', 'unset'))
            : t('单独指定：', 'Dedicated: ') + ((regBoxes.find(function (x) { return x.id === boundVal; }) || {}).name || (boundVal + ' (' + t('已删除/不可用', 'missing') + ')'))));
      var wsHintHtml = wsOverride
        ? '<div class="mono" style="font-size:11px;color:var(--text-muted);margin-top:2px" data-private>' + t('工作目录覆盖: ', 'Workspace override: ') + esc(wsOverride) + '</div>'
        : ((usesHost && savedIsolation === 'isolated')
          ? '<div class="mono" style="font-size:11px;color:var(--text-muted);margin-top:2px" data-private>' + t('隔离工作目录: ', 'Isolated workspace: ') + esc((savedHostWs || '<host-workspace>') + '/' + ag.id) + '</div>'
          : '');
      return (
        '<div class="box-bind-row">' +
        '<div class="row" style="gap:10px;min-width:0;flex:1">' +
        RokBotSvg.botAvatar(ag.avatarStyle || 'orb', ag.avatarColor || 'blue', 30) +
        '<div style="min-width:0">' +
        '<div style="font-size:13.5px;font-weight:600;color:var(--text-primary)">' + esc(ag.name || ag.id) + (ag.isGroup ? ' <span class="badge badge-info">' + t('群聊', 'Group') + '</span>' : '') + '</div>' +
        '<div style="font-size:11.5px;color:var(--text-secondary)">' + esc(effHint) + '</div>' +
        wsHintHtml +
        '</div>' +
        '</div>' +
        '<div class="row" style="gap:8px;flex-wrap:wrap">' +
        '<select class="select" style="width:240px;max-width:100%" data-bot-box-select="' + esc(ag.id) + '">' +
        opsBuildBoxSelectOptions(regBoxes, boundVal, { includeDefault: true }) +
        '</select>' +
        '<button type="button" class="btn btn-secondary btn-xs" data-edit-bot-ws="' + esc(ag.id) + '">' + (wsOverride ? t('工作目录 ✓', 'Workspace ✓') : t('工作目录', 'Workspace')) + '</button>' +
        '</div>' +
        '</div>'
      );
    }).join('');

    /* ----- Per-User Box Assignment ----- */
    var userBoxRowsHtml = (state.users || []).map(function (u) {
      var uCfg = (u.boxConfig) || (reg.userBoxes && reg.userBoxes[u.id]) || null;
      var curBoxVal = (uCfg && uCfg.enabled === false) ? 'none' : ((uCfg && uCfg.executionBoxId) || 'default');
      var presetLabel = (uCfg && uCfg.preset === 'high') ? t('4核 8G', '4 vCPU / 8G') : t('2核 4G', '2 vCPU / 4G');
      return (
        '<div class="box-bind-row">' +
        '<div style="min-width:0;flex:1">' +
        '<div class="row" style="gap:7px"><strong style="font-size:13.5px">' + esc(u.displayName || u.username) + '</strong><span class="mono" style="font-size:11.5px;color:var(--text-muted)">@' + esc(u.username) + '</span><span class="badge ' + (u.role === 'admin' ? 'badge-info' : '') + '">' + esc(u.role) + '</span><span class="badge">' + esc(presetLabel) + '</span></div>' +
        '<div style="font-size:11.5px;color:var(--text-secondary)">' + (uCfg && uCfg.dedicatedHost ? (t('独立主机覆盖: ', 'Dedicated host: ') + esc(uCfg.dedicatedHost)) : (curBoxVal === 'default' ? t('跟随全局默认 Box', 'Follow global default') : (curBoxVal === 'none' ? t('已关闭 Box', 'Box disabled') : (curBoxVal === 'host' ? t('宿主机直跑', 'Host direct') : (t('专属 Box: ', 'Assigned: ') + esc(curBoxVal)))))) + '</div>' +
        '</div>' +
        '<div class="row" style="gap:8px;flex-wrap:wrap">' +
        '<select class="select" style="width:210px;max-width:100%" data-user-box-select="' + esc(u.id) + '">' +
        opsBuildBoxSelectOptions(regBoxes, curBoxVal, { includeDefault: true, defaultLabel: t('跟随全局默认', 'Follow Global Default') }) +
        '</select>' +
        '<button type="button" class="btn btn-secondary btn-xs" data-exec-edit-user-box="' + esc(u.id) + '">' + t('详细配额', 'Quota') + '</button>' +
        '</div>' +
        '</div>'
      );
    }).join('');

    var cuaRows = (state.computers || []).map(function (c) {
      var dispCount = Array.isArray(c.displays) ? c.displays.length : 0;
      return (
        '<tr>' +
        '<td data-private><strong>' + esc(c.label || c.id) + '</strong><div class="mono" style="font-size:11px;color:var(--text-muted)">' + esc(c.id) + '</div></td>' +
        '<td><span class="badge">' + esc(c.platform || '-') + '</span></td>' +
        '<td>' + (c.connected ? '<span class="badge badge-success">' + t('在线', 'Online') + '</span>' : '<span class="badge">' + t('离线', 'Offline') + '</span>') + '</td>' +
        '<td>' + switchHtml('', Boolean(c.cuaEnabled), 'data-toggle-comp-cua="' + esc(c.id) + '"') + '</td>' +
        '<td>' + dispCount + ' ' + t('块屏幕', 'display(s)') + '</td>' +
        '<td><div class="row" style="gap:6px">' +
        (c.connected ? '<button type="button" class="btn btn-danger btn-xs" data-stop-comp-cua="' + esc(c.id) + '">' + t('急停', 'Stop') + '</button>' : '') +
        '<button type="button" class="btn btn-secondary btn-xs" data-rename-comp="' + esc(c.id) + '">' + t('重命名', 'Rename') + '</button>' +
        '<button type="button" class="btn btn-danger btn-xs" data-del-comp="' + esc(c.id) + '">' + t('移除', 'Remove') + '</button>' +
        '</div></td>' +
        '</tr>'
      );
    }).join('');

    var vncRows = (state.vncViewers || []).map(function (v) {
      var agentId = v.agentId || 'main';
      var slot = v.slot === 'fork' ? 'fork' : 'desktop';
      return (
        '<tr>' +
        '<td class="mono">' + esc(agentId) + '</td>' +
        '<td><span class="badge badge-info">' + esc(slot) + '</span></td>' +
        '<td data-private class="mono">' + esc(v.userId || '-') + '</td>' +
        '<td data-private class="mono">' + esc(v.remoteAddr || '-') + '</td>' +
        '<td>' + esc(fmtTime(v.connectedAtMs)) + '</td>' +
        '<td><button type="button" class="btn btn-secondary btn-xs" data-open-vnc-agent="' + esc(agentId) + '" data-open-vnc-slot="' + esc(slot) + '">' + t('打开 VNC 画面', 'Open VNC') + '</button></td>' +
        '</tr>'
      );
    }).join('');

    return (
      '<section data-page="execution">' +
      '<div class="page-header">' +
      '<div><h1 class="page-title">' + t('执行环境', 'Execution Environment') + '</h1><p class="page-sub">' + t('统一管理本机 Box、Instabox 云电脑、多节点注册、指定 Bot 单独 Box 与多用户 Box 分配', 'Manage local Box, Instabox cloud desktops, multi-box registry, per-Bot & per-User Box bindings') + '</p></div>' +
      '<div class="row" style="gap:8px">' +
      '<button type="button" class="btn btn-secondary btn-sm" id="runBoxDoctorBtn">' + t('运行自检', 'Run Doctor') + '</button>' +
      '<button type="button" class="btn btn-sm" id="saveBoxConfigBtn">' + t('保存并生效', 'Save & Apply') + '</button>' +
      '</div>' +
      '</div>' +

      '<div class="mode-cards-grid" style="margin-bottom:16px">' + modeCardsHtml + '</div>' +

      '<div class="grid-2" style="margin-bottom:18px;align-items:stretch">' +
      configFormHtml +
      renderExecutionDoctorCard() +
      '</div>' +

      '<div class="card-flush" id="boxesRegistryCard" style="margin-bottom:18px">' +
      '<div class="row" style="justify-content:space-between;align-items:center;padding:16px;border-bottom:1px solid var(--border-subtle);flex-wrap:wrap;gap:10px">' +
      '<div><div style="font-size:15px;font-weight:600">' + t('已注册 Box', 'Registered Boxes') + ' <span class="badge" style="margin-left:6px">' + regBoxes.length + '</span></div>' +
      '<div style="font-size:12.5px;color:var(--text-secondary)">' + t('本机 Box 由当前部署自带；可在此注册多台远程执行节点与 Instabox 云电脑', 'Built-in local Box is co-deployed; register additional remote nodes or Instabox cloud desktops here') + '</div></div>' +
      '<div class="row" style="gap:8px;flex-wrap:wrap">' +
      (regBoxes.length > 0 ? '<select class="select" id="execDefaultBoxSelect" style="width:210px" title="' + t('全局默认 Box', 'Global Default Box') + '">' + defaultBoxOptionsHtml + '</select>' : '') +
      '<button type="button" class="btn btn-sm" id="addRegisteredBoxBtn">+ ' + t('注册执行节点', 'Add Box') + '</button>' +
      '</div>' +
      '</div>' +
      '<div class="box-reg-list">' + (regRowsHtml || '<div style="padding:18px;color:var(--text-muted);font-size:13px">' + t('尚未注册任何 Box，请先在上方配置本机 Box 地址或点击「注册执行节点」', 'No Boxes registered yet') + '</div>') + '</div>' +
      '</div>' +

      '<div class="card" id="instaboxCard" style="margin-bottom:18px">' +
      '<div class="row" style="justify-content:space-between;align-items:center;margin-bottom:12px;flex-wrap:wrap;gap:8px">' +
      '<div><div style="font-size:15px;font-weight:600">' + t('一键接入 Instabox 云电脑', 'Connect Instabox Cloud Desktop') + '</div>' +
      '<div style="font-size:12.5px;color:var(--text-secondary)">' + t('自动部署新版 rokbot-box 容器（内置 Office 与反爬伪装）、回环安全网关、私有 18443 端口发布与边缘 Cookie；闲置时自动休眠不保活', 'Deploys native rokbot-box (with Office & anti-bot stealth), loopback gateway, private port & edge cookie; skips idle pings so VMs auto-suspend') + '</div></div>' +
      '<span class="badge badge-info">' + t('API Key 仅内存使用', 'API Key Memory-Only') + '</span>' +
      '</div>' +
      '<form id="instaboxOnboardForm">' +
      '<div class="grid-3">' +
      '<div class="field-group"><label class="field-label">' + t('Instabox API Key', 'Instabox API Key') + '</label><input class="input mono" type="password" id="instaboxApiKey" autocomplete="off" spellcheck="false" data-private placeholder="ibk_..." required /></div>' +
      '<div class="field-group"><label class="field-label">' + t('已有机器 ID（留空自动创建）', 'Existing Machine ID (optional)') + '</label><input class="input mono" id="instaboxMachineId" spellcheck="false" placeholder="m_..." /></div>' +
      '<div class="field-group"><label class="field-label">' + t('显示名称（可选）', 'Display Name (optional)') + '</label><input class="input" id="instaboxName" placeholder="Instabox 云电脑" /></div>' +
      '</div>' +
      ibMachineListHtml +
      '<div class="row" style="justify-content:space-between;align-items:center;margin-top:8px;flex-wrap:wrap;gap:10px">' +
      '<button type="button" class="instabox-adv-toggle" id="instaboxAdvToggle">' + opsChevSvg(Boolean(state.instaboxAdvOpen)) + '<span>' + t('高级选项（规格 / 端口 / 绑定）', 'Advanced Options (spec / port / binding)') + '</span></button>' +
      '<div class="row" style="gap:8px">' +
      '<button type="button" class="btn btn-secondary btn-sm" id="instaboxFetchMachinesBtn">' + t('查询已有机器', 'List Machines') + '</button>' +
      '<button type="submit" class="btn btn-sm" id="instaboxConnectBtn">' + t('一键接入', 'Connect Instabox') + '</button>' +
      '</div>' +
      '</div>' +
      (state.instaboxAdvOpen
        ? '<div class="instabox-adv-panel">' +
          '<div class="grid-3">' +
          '<div class="field-group"><label class="field-label">vCPU</label><input class="input" id="instaboxVcpus" type="number" min="1" max="16" value="4" /></div>' +
          '<div class="field-group"><label class="field-label">' + t('内存 (MiB)', 'Memory (MiB)') + '</label><input class="input" id="instaboxMem" type="number" min="1024" max="65536" value="8192" /></div>' +
          '<div class="field-group"><label class="field-label">' + t('网关端口', 'Gateway Port') + '</label><input class="input" id="instaboxPort" type="number" min="1024" max="65535" value="18443" /></div>' +
          '</div>' +
          '<div class="field-group"><label class="field-label">' + t('Box 镜像（默认最新自研镜像）', 'Box Image (defaults to latest native image)') + '</label><input class="input mono" id="instaboxBoxImage" spellcheck="false" placeholder="ghcr.io/hongfaqiu/rokbot-box:latest" /></div>' +
          '<div class="grid-2">' +
          '<div class="field-group"><label class="field-label">' + t('接入后绑定到指定 Bot', 'Assign to Bot') + '</label><select class="select" id="instaboxAssignBot">' + ibBotOpts + '</select></div>' +
          '<div class="field-group"><label class="field-label">' + t('接入后分配给指定用户', 'Assign to User') + '</label><select class="select" id="instaboxAssignUser">' + ibUserOpts + '</select></div>' +
          '</div>' +
          '<label class="row" style="gap:8px;font-size:13px">' + switchHtml('instaboxSetDefault', false) + '<span>' + t('接入完成后设为全局默认 Box', 'Set as global default Box after onboarding') + '</span></label>' +
          '</div>'
        : '') +
      '</form>' +
      ibResultHtml +
      '</div>' +

      '<div class="card-flush" id="botBoxesCard" style="margin-bottom:18px">' +
      '<div class="row" style="justify-content:space-between;align-items:center;padding:16px;border-bottom:1px solid var(--border-subtle)">' +
      '<div><div style="font-size:15px;font-weight:600">' + t('指定 Bot 单独 Box', 'Per-Bot Dedicated Box') + ' <span class="badge" style="margin-left:6px">' + (state.agents || []).length + ' ' + t('个 Bot', 'Bot(s)') + '</span></div>' +
      '<div style="font-size:12.5px;color:var(--text-secondary)">' + t('优先级：Bot 单独指定 → 所属用户专属 Box → 全局默认 Box；单独指定的 Box 不可用时不会静默回退', 'Precedence: Bot binding → Owner User Box → Global Default (explicit bindings fail closed)') + '</div></div>' +
      '</div>' +
      (botRowsHtml || '<div style="padding:18px;color:var(--text-muted);font-size:13px">' + t('暂无 Bot', 'No Bots found') + '</div>') +
      '</div>' +

      '<div class="card-flush" id="userBoxesCard" style="margin-bottom:18px">' +
      '<div class="row" style="justify-content:space-between;align-items:center;padding:16px;border-bottom:1px solid var(--border-subtle);flex-wrap:wrap;gap:10px">' +
      '<div><div style="font-size:15px;font-weight:600">' + t('多用户 Box 策略与用户专属 Box 分配', 'Multi-User Box Policy & Assignments') + ' <span class="badge badge-info" style="margin-left:6px">' + esc(opsPolicyModeLabel(policy.mode)) + '</span></div>' +
      '<div style="font-size:12.5px;color:var(--text-secondary)">' + t('可为其他成员指定专属本机/远程/Instabox 云电脑或独立配额，也可在「成员与权限」页面统一配置', 'Assign dedicated Boxes & quotas for other users here or in Users & Roles') + '</div></div>' +
      '<button type="button" class="btn btn-secondary btn-sm" id="execConfigTenantPolicyBtn">' + t('配置分配策略', 'Configure Policy') + '</button>' +
      '</div>' +
      (userBoxRowsHtml || '<div style="padding:18px;color:var(--text-muted);font-size:13px">' + t('暂无成员账号', 'No users found') + '</div>') +
      '</div>' +

      '<div class="card">' +
      '<div class="row" style="justify-content:space-between;align-items:center;margin-bottom:12px">' +
      '<div><div style="font-size:15px;font-weight:600">' + t('桌面 CUA 节点与实时 VNC 会话', 'Desktop CUA Nodes & Live VNC Sessions') + '</div><div style="font-size:12.5px;color:var(--text-secondary)">' + t('管理已注册桌面操控节点并查看活跃屏幕流会话', 'Manage registered desktop CUA nodes and active screen viewer sessions') + '</div></div>' +
      '<button type="button" class="btn btn-secondary btn-xs" id="execOpenMainVncBtn">' + t('打开 VNC 画面', 'Open VNC') + '</button>' +
      '</div>' +
      '<div style="font-size:12px;font-weight:600;color:var(--text-secondary);margin-bottom:8px">' + t('桌面 CUA 节点', 'Desktop CUA Nodes') + ' (' + (state.computers || []).length + ')</div>' +
      '<div class="table-wrap" style="margin-bottom:16px"><table><thead><tr><th>' + t('节点名称', 'Machine') + '</th><th>' + t('平台', 'Platform') + '</th><th>' + t('连接状态', 'Status') + '</th><th>CUA</th><th>' + t('显示器', 'Displays') + '</th><th></th></tr></thead><tbody>' + (cuaRows || '<tr><td colspan="6" style="color:var(--text-muted)">' + t('暂无已注册桌面 CUA 节点', 'No Desktop CUA nodes registered') + '</td></tr>') + '</tbody></table></div>' +
      '<div style="font-size:12px;font-weight:600;color:var(--text-secondary);margin-bottom:8px">' + t('活跃 VNC 会话', 'Active VNC Sessions') + ' (' + (state.vncViewers || []).length + ')</div>' +
      '<div class="table-wrap"><table><thead><tr><th>Bot</th><th>' + t('槽位', 'Slot') + '</th><th>' + t('用户', 'User') + '</th><th>' + t('来源 IP', 'Remote IP') + '</th><th>' + t('连接时间', 'Connected At') + '</th><th></th></tr></thead><tbody>' + (vncRows || '<tr><td colspan="6" style="color:var(--text-muted)">' + t('当前无活跃 VNC 会话', 'No active VNC viewer sessions') + '</td></tr>') + '</tbody></table></div>' +
      '</div>' +

      '<div class="card" id="acpAgentsCard" style="margin-top:18px">' +
      '<div class="row" style="justify-content:space-between;align-items:center;margin-bottom:12px;flex-wrap:wrap;gap:8px">' +
      '<div><div style="font-size:15px;font-weight:600">' + t('外部 ACP Agent', 'External ACP Agents') + ' <span class="badge" style="margin-left:6px">' + (state.acpAgents || []).length + '</span></div>' +
      '<div style="font-size:12.5px;color:var(--text-secondary)">' + t('配置可供 Bot 通过内核 acp_* 工具直接调用的外部 Coding Agent（启用后工具自动可见）', 'Configure external ACP coding agents exposed to Bots via kernel acp_* tools') + '</div></div>' +
      '<div class="row" style="gap:6px;flex-wrap:wrap">' +
      ((state.acpPresets || []).map(function (p) {
        var avail = p.available === true;
        var titleAttr = avail
          ? (p.executablePath || p.command)
          : (t('未检测到 ', 'Not found: ') + p.command + (p.installHint ? (' · ' + p.installHint) : ''));
        var styleAttr = avail ? '' : 'opacity:0.65;';
        var dot = avail ? '● ' : '○ ';
        return '<button type="button" class="btn btn-secondary btn-xs" style="' + styleAttr + '" title="' + esc(titleAttr) + '" data-acp-preset="' + esc(p.id) + '">' + dot + '+ ' + esc(p.name) + '</button>';
      }).join('')) +
      '</div>' +
      '</div>' +
      '<div id="acpPresetHint" style="font-size:11.5px;color:var(--text-muted);margin-bottom:8px;min-height:14px"></div>' +
      '<div class="table-wrap" style="margin-bottom:14px"><table><thead><tr><th>ID</th><th>' + t('名称', 'Name') + '</th><th>' + t('命令', 'Command') + '</th><th>' + t('沙箱', 'Sandbox') + '</th><th>' + t('范围', 'Scope') + '</th><th>' + t('状态', 'Status') + '</th><th></th></tr></thead><tbody>' +
      ((state.acpAgents || []).length > 0
        ? (state.acpAgents || []).map(function (ag) {
            var envCount = ag.env ? Object.keys(ag.env).length : 0;
            return '<tr>' +
              '<td class="mono">' + esc(ag.id) + '</td>' +
              '<td>' + esc(ag.name) + (ag.description ? '<div style="font-size:11px;color:var(--text-muted)">' + esc(ag.description) + '</div>' : '') + '</td>' +
              '<td class="mono" style="font-size:12px">' + esc(ag.command + ((ag.args && ag.args.length) ? (' ' + ag.args.join(' ')) : '')) + (envCount > 0 ? ' <span class="badge">env:' + envCount + '</span>' : '') + '</td>' +
              '<td><span class="badge">' + esc(ag.sandbox || 'workspace-write') + '</span></td>' +
              '<td><span class="badge">' + esc(ag.accessScope || 'admin') + '</span></td>' +
              '<td>' + (ag.enabled ? '<span class="badge badge-success">' + t('已启用', 'Enabled') + '</span>' : '<span class="badge">' + t('已禁用', 'Disabled') + '</span>') + '</td>' +
              '<td style="text-align:right;white-space:nowrap">' +
              '<button type="button" class="btn btn-secondary btn-xs" data-acp-edit="' + esc(ag.id) + '">' + t('编辑', 'Edit') + '</button> ' +
              '<button type="button" class="btn btn-secondary btn-xs" data-acp-probe="' + esc(ag.id) + '">' + t('探测', 'Probe') + '</button> ' +
              '<button type="button" class="btn btn-secondary btn-xs" data-acp-toggle="' + esc(ag.id) + '">' + (ag.enabled ? t('禁用', 'Disable') : t('启用', 'Enable')) + '</button> ' +
              '<button type="button" class="btn btn-secondary btn-xs" style="color:var(--danger)" data-acp-del="' + esc(ag.id) + '">' + t('删除', 'Delete') + '</button>' +
              '</td></tr>';
          }).join('')
        : '<tr><td colspan="7" style="color:var(--text-muted)">' + t('尚未配置外部 ACP Agent；点击上方预设或使用下方表单添加', 'No external ACP agents configured yet') + '</td></tr>') +
      '</tbody></table></div>' +
      '<form id="acpAgentForm" style="border-top:1px solid var(--border-subtle);padding-top:12px">' +
      '<input type="hidden" id="acpFormPresetId" value="" />' +
      '<input type="hidden" id="acpFormEnabled" value="true" />' +
      '<div class="grid-3">' +
      '<div class="field-group"><label class="field-label">ID</label><input class="input mono" id="acpFormId" placeholder="claude-code" required /></div>' +
      '<div class="field-group"><label class="field-label">' + t('显示名称', 'Display Name') + '</label><input class="input" id="acpFormName" placeholder="Claude Code (ACP)" required /></div>' +
      '<div class="field-group"><label class="field-label">' + t('沙箱模式', 'Sandbox Mode') + '</label><select class="select" id="acpFormSandbox"><option value="workspace-write">workspace-write</option><option value="read-only">read-only</option><option value="none">none</option></select></div>' +
      '</div>' +
      '<div class="grid-3">' +
      '<div class="field-group"><label class="field-label">' + t('可执行命令', 'Command') + '</label><input class="input mono" id="acpFormCommand" placeholder="claude-agent-acp" required /></div>' +
      '<div class="field-group"><label class="field-label">' + t('参数（空格分隔）', 'Args (space-separated)') + '</label><input class="input mono" id="acpFormArgs" placeholder="--experimental-acp" /></div>' +
      '<div class="field-group"><label class="field-label">' + t('访问范围', 'Access Scope') + '</label><select class="select" id="acpFormAccessScope"><option value="admin">' + t('仅管理员 (默认)', 'Admin only (default)') + '</option><option value="all">' + t('所有成员', 'All users') + '</option></select></div>' +
      '</div>' +
      '<div class="grid-3">' +
      '<div class="field-group"><label class="field-label">' + t('默认模式 (defaultMode)', 'Default Mode') + '</label><input class="input mono" id="acpFormDefaultMode" placeholder="default" /></div>' +
      '<div class="field-group"><label class="field-label">' + t('默认模型 (defaultModel)', 'Default Model') + '</label><input class="input mono" id="acpFormDefaultModel" placeholder="" /></div>' +
      '<div class="field-group"><label class="field-label">' + t('描述 (description)', 'Description') + '</label><input class="input" id="acpFormDescription" placeholder="" /></div>' +
      '</div>' +
      '<div class="grid-2">' +
      '<div class="field-group"><label class="field-label">' + t('允许工作区目录（逗号或换行分隔，allowedCwds）', 'Allowed Workspace Paths (comma/newline)') + '</label><textarea class="textarea mono" id="acpFormAllowedCwds" rows="2" placeholder="/Users/me/workspace"></textarea></div>' +
      '<div class="field-group"><label class="field-label">' + t('额外只读目录（逗号或换行分隔）', 'Extra Read Paths (comma/newline)') + '</label><textarea class="textarea mono" id="acpFormExtraRead" rows="2" placeholder="~/.claude"></textarea></div>' +
      '</div>' +
      '<div class="grid-2">' +
      '<div class="field-group"><label class="field-label">' + t('额外可写目录（逗号或换行分隔，extraWritePaths）', 'Extra Write Paths (comma/newline)') + '</label><textarea class="textarea mono" id="acpFormExtraWrite" rows="2" placeholder="~/.cache"></textarea></div>' +
      '<div class="grid-2">' +
      '<div class="field-group"><label class="field-label">' + t('连接池空闲 TTL (ms，0 关闭)', 'Idle Pool TTL (ms)') + '</label><input class="input mono" id="acpFormIdleTtl" type="number" min="0" placeholder="300000" /></div>' +
      '<div class="field-group"><label class="field-label">' + t('单次超时 (ms)', 'Run Timeout (ms)') + '</label><input class="input mono" id="acpFormTimeoutMs" type="number" min="5000" max="3600000" placeholder="1800000" /></div>' +
      '</div>' +
      '</div>' +
      '<div class="field-group">' +
      '<div class="row" style="justify-content:space-between;align-items:center;margin-bottom:6px">' +
      '<label class="field-label" style="margin:0">' + t('环境变量 (env，支持 {{vault:名称}} 引用)', 'Environment Variables (supports {{vault:name}})') + '</label>' +
      '<button type="button" class="btn btn-secondary btn-xs" id="acpAddEnvRowBtn">+ ' + t('添加变量', 'Add Env') + '</button>' +
      '</div>' +
      '<div id="acpEnvRows" style="display:flex;flex-direction:column;gap:6px"></div>' +
      '</div>' +
      '<div class="grid-2" style="align-items:start">' +
      '<div class="field-group">' +
      '<label class="field-label">' + t('允许调用的 Bot（不勾选 = 全部允许）', 'Allowed Bots (none selected = all allowed)') + '</label>' +
      '<div id="acpAllowedAgentsWrap" style="display:flex;flex-wrap:wrap;gap:8px;padding:6px 8px;border:1px solid var(--border-subtle);border-radius:8px">' +
      ((state.agents || []).length > 0
        ? (state.agents || []).map(function (b) {
            return '<button type="button" class="pill-btn" data-acp-allowed-agent="' + esc(b.id) + '" data-selected="0">' + esc(b.name || b.id) + ' <span class="mono" style="opacity:0.75">(' + esc(b.id) + ')</span></button>';
          }).join('')
        : '<span style="font-size:12px;color:var(--text-muted)">' + t('无 Bot', 'No bots') + '</span>') +
      '</div>' +
      '</div>' +
      '<div class="field-group">' +
      switchRowHtml('acpFormInjectMcp', true, t('自动注入 RokBot MCP（injectRokbotMcp）', 'Inject RokBot MCP bridge'), t('默认开启，使外部 Agent 可回调 RokBot MCP 工具', 'Enabled by default so external agents can call RokBot MCP tools')) +
      '</div>' +
      '</div>' +
      '<div class="row" style="justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-top:8px">' +
      '<span id="acpProbeStatus" style="font-size:12px;color:var(--text-secondary)"></span>' +
      '<div class="row" style="gap:6px">' +
      '<button type="button" class="btn btn-secondary btn-sm" id="acpFormResetBtn">' + t('清空表单', 'Reset') + '</button>' +
      '<button type="button" class="btn btn-secondary btn-sm" id="acpTestConnBtn">' + t('测试连接', 'Test Connection') + '</button>' +
      '<button type="submit" class="btn btn-sm">' + t('保存 ACP Agent', 'Save ACP Agent') + '</button>' +
      '</div>' +
      '</div>' +
      '</form>' +
      '<div style="border-top:1px solid var(--border-subtle);margin-top:16px;padding-top:12px">' +
      '<div class="row" style="justify-content:space-between;align-items:center;margin-bottom:8px">' +
      '<strong style="font-size:13.5px">' + t('ACP 运行记录', 'ACP Runs') + ' <span class="badge">' + (state.acpRuns || []).length + '</span></strong>' +
      '<button type="button" class="btn btn-secondary btn-xs" id="acpRunsRefreshBtn">' + t('刷新', 'Refresh') + '</button>' +
      '</div>' +
      '<div class="table-wrap"><table><thead><tr><th>Agent</th><th>Bot</th><th>Session</th><th>' + t('状态', 'Status') + '</th><th>Stop</th><th>' + t('用量', 'Usage') + '</th><th>' + t('时间', 'Started') + '</th><th>' + t('错误', 'Error') + '</th></tr></thead><tbody>' +
      ((state.acpRuns || []).length > 0
        ? (state.acpRuns || []).map(function (r) {
            var dur = (r.endedAtMs && r.startedAtMs) ? (Math.max(0, Math.round((r.endedAtMs - r.startedAtMs) / 1000)) + 's') : '-';
            var usageTxt = r.usage ? ((r.usage.totalTokens || ((r.usage.inputTokens || 0) + (r.usage.outputTokens || 0))) + ' tok') : '-';
            var stCls = r.status === 'completed' ? ' badge-success' : (r.status === 'failed' ? ' badge-danger' : ' badge-info');
            return '<tr>' +
              '<td class="mono">' + esc(r.profileId || '-') + '</td>' +
              '<td class="mono">' + esc(r.agentId || '-') + '</td>' +
              '<td class="mono" style="font-size:11px">' + esc(r.sessionId ? String(r.sessionId).slice(0, 10) : '-') + '</td>' +
              '<td><span class="badge' + stCls + '">' + esc(r.status || '-') + '</span></td>' +
              '<td style="font-size:11.5px">' + esc(r.stopReason || '-') + '</td>' +
              '<td class="mono" style="font-size:11.5px">' + esc(usageTxt) + '</td>' +
              '<td style="font-size:11.5px">' + esc(r.startedAtMs ? fmtTime(r.startedAtMs) : '-') + ' <span style="color:var(--text-muted)">(' + esc(dur) + ')</span></td>' +
              '<td style="font-size:11.5px;color:var(--danger);max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="' + esc(r.error || '') + '">' + esc(r.error || '-') + '</td>' +
              '</tr>';
          }).join('')
        : '<tr><td colspan="8" style="color:var(--text-muted)">' + t('暂无 ACP 运行记录', 'No ACP runs yet') + '</td></tr>') +
      '</tbody></table></div>' +
      '</div>' +
      '</div>' +
      '</section>'
    );
  }
`;
