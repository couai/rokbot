export const ADMIN_UI_OPS_DEVICES_JS = `
  /* ========================== 2. DEVICES & SESSIONS PAGE ========================== */
  async function loadDevices() {
    opsEnsureState();
    var res = await Promise.all([
      api('/devices'),
      api('/users').catch(function () { return { users: [] }; }),
      api('/computers').catch(function () { return localApi('/computers').catch(function () { return { computers: [] }; }); }),
      api('/network').catch(function () { return null; })
    ]);
    state.devices = res[0].devices || [];
    state.devicesSummary = res[0].summary || null;
    state.users = res[1].users || [];
    state.computers = res[2].computers || [];
    state.tailcatNet = res[3] || null;
    state.tailcatLink = '';
    if (state.tailcatNet && state.tailcatNet.hasLink) {
      try {
        var lk = await api('/network/link', { method: 'POST', body: '{}' });
        state.tailcatLink = (lk && lk.link) || '';
      } catch (e) {
        state.tailcatLink = '';
      }
    }
  }

  function renderDevicesPage() {
    opsEnsureState();
    var hostOrigin = (state.sessionMeta && state.sessionMeta.publicUrl) || window.location.origin;
    var deepLink = 'rokbot-local://connect?url=' + encodeURIComponent(hostOrigin) +
      (state.tailcatLink ? '&tailcat=' + encodeURIComponent(state.tailcatLink) : '');
    var userById = {};
    (state.users || []).forEach(function (u) { userById[u.id] = u; });

    var allDevices = state.devices || [];
    var nowMs = Date.now();
    var recentWindowMs = 24 * 60 * 60 * 1000;
    function getSessionState(d) {
      if (d.sessionState) return d.sessionState;
      if (d.revokedAtMs) return 'revoked';
      if (d.online) return 'online';
      return (nowMs - Number(d.lastSeenAtMs || 0) < recentWindowMs) ? 'recent' : 'idle';
    }

    var sum = state.devicesSummary;
    if (!sum) {
      var cOn = 0, cRec = 0, cIdle = 0, cRev = 0;
      allDevices.forEach(function (d) {
        var st = getSessionState(d);
        if (st === 'online') cOn += 1;
        else if (st === 'recent') cRec += 1;
        else if (st === 'idle') cIdle += 1;
        else cRev += 1;
      });
      sum = { online: cOn, recent: cRec, idle: cIdle, revoked: cRev, active: cOn + cRec + cIdle, duplicates: 0, total: allDevices.length };
    }

    var activeTabCount = Number(sum.online || 0) + Number(sum.recent || 0);
    var filter = state.devicesFilter || 'active';
    var filteredDevices = allDevices.filter(function (d) {
      var st = getSessionState(d);
      if (filter === 'active') return st === 'online' || st === 'recent';
      if (filter === 'idle') return st === 'idle';
      if (filter === 'revoked') return st === 'revoked';
      return true;
    });

    var devRows = filteredDevices.map(function (d) {
      var st = getSessionState(d);
      var owner = userById[d.userId];
      var ownerLabel = d.ownerUsername || d.username || (owner && owner.username) || d.userId || '-';
      var ownerDisplay = d.ownerDisplayName || d.displayName || (owner && owner.displayName) || '';
      var badgeHtml = '';
      if (st === 'online') {
        badgeHtml = '<span class="badge badge-success"><span style="display:inline-block;width:6px;height:6px;border-radius:999px;background:currentColor;margin-right:5px;vertical-align:middle"></span>' + t('在线', 'Online') + '</span>';
      } else if (st === 'recent') {
        badgeHtml = '<span class="badge badge-info">' + t('近期活跃', 'Recent') + '</span>';
      } else if (st === 'idle') {
        badgeHtml = '<span class="badge badge-warning">' + t('已离线', 'Idle') + '</span>';
      } else {
        badgeHtml = '<span class="badge badge-danger">' + t('已吊销', 'Revoked') + '</span>';
      }
      var actionHtml = st === 'revoked'
        ? '<button type="button" class="btn btn-secondary btn-xs" data-del-dev="' + esc(d.id) + '">' + t('删除记录', 'Delete') + '</button>'
        : '<button type="button" class="btn btn-danger btn-xs" data-revoke-dev="' + esc(d.id) + '">' + t('撤销', 'Revoke') + '</button>';
      return (
        '<tr>' +
        '<td data-private><strong>' + esc(d.deviceName) + '</strong></td>' +
        '<td data-private><span class="mono">@' + esc(ownerLabel) + '</span>' + (ownerDisplay && ownerDisplay !== ownerLabel ? ' <span style="font-size:11.5px;color:var(--text-muted)">(' + esc(ownerDisplay) + ')</span>' : '') + '</td>' +
        '<td><span class="badge">' + esc(d.platform) + '</span></td>' +
        '<td>' + esc(d.clientKind) + '</td>' +
        '<td>' + esc(fmtTime(d.lastSeenAtMs)) + ' <span style="font-size:11.5px;color:var(--text-muted)">· ' + esc(opsFmtRelativeAge(d.lastSeenAtMs)) + '</span></td>' +
        '<td>' + badgeHtml + '</td>' +
        '<td>' + actionHtml + '</td>' +
        '</tr>'
      );
    }).join('');

    var emptyMsgHtml = '';
    if (!devRows) {
      if (filter === 'active' && Number(sum.idle || 0) > 0) {
        emptyMsgHtml = '<tr><td colspan="7" style="color:var(--text-muted);padding:18px 16px">' +
          t('当前暂无 24 小时内活跃的客户端，另有 ', 'No active devices in the last 24h; ') + esc(String(sum.idle)) + t(' 条历史离线会话。', ' historical idle session(s) exist.') +
          ' <button type="button" class="btn btn-secondary btn-xs" style="margin-left:8px" data-dev-filter="idle">' + t('查看长期离线', 'View Idle') + '</button>' +
          '</td></tr>';
      } else {
        emptyMsgHtml = '<tr><td colspan="7" style="color:var(--text-muted);padding:18px 16px">' + t('当前分类下暂无设备记录', 'No devices in this view') + '</td></tr>';
      }
    }

    var filterBtnsHtml =
      '<div class="row" style="gap:6px;flex-wrap:wrap">' +
      '<button type="button" class="pill-btn' + (filter === 'active' ? ' active' : '') + '" data-dev-filter="active">' + t('当前在线 / 近期活跃', 'Online / Recent') + ' (' + activeTabCount + ')</button>' +
      '<button type="button" class="pill-btn' + (filter === 'idle' ? ' active' : '') + '" data-dev-filter="idle">' + t('长期离线', 'Idle 24h+') + ' (' + Number(sum.idle || 0) + ')</button>' +
      '<button type="button" class="pill-btn' + (filter === 'revoked' ? ' active' : '') + '" data-dev-filter="revoked">' + t('已吊销', 'Revoked') + ' (' + Number(sum.revoked || 0) + ')</button>' +
      '<button type="button" class="pill-btn' + (filter === 'all' ? ' active' : '') + '" data-dev-filter="all">' + t('全部', 'All') + ' (' + Number(sum.total || 0) + ')</button>' +
      '</div>';

    var cleanupBtnsHtml =
      '<div class="row" style="gap:6px;flex-wrap:wrap">' +
      (Number(sum.duplicates || 0) > 0 ? '<button type="button" class="btn btn-secondary btn-xs" id="dedupDevicesBtn">' + t('清理重复', 'Deduplicate') + ' (' + sum.duplicates + ')</button>' : '') +
      (Number(sum.idle || 0) > 0 ? '<button type="button" class="btn btn-danger btn-xs" id="cleanStaleDevicesBtn">' + t('清理 24h+ 离线会话', 'Clean 24h+ Idle') + ' (' + sum.idle + ')</button>' : '') +
      (Number(sum.revoked || 0) > 0 ? '<button type="button" class="btn btn-secondary btn-xs" id="cleanRevokedDevicesBtn">' + t('清空已吊销', 'Purge Revoked') + '</button>' : '') +
      '</div>';

    var pushFb = state.pushTestFeedback;
    var pushFbHtml = '';
    if (pushFb) {
      var fbClass = pushFb.ok ? 'badge-success' : 'badge-danger';
      pushFbHtml = '<div id="pushTestFeedback" style="margin-top:10px;display:flex;align-items:center;gap:8px;flex-wrap:wrap">' +
        '<span class="badge ' + fbClass + '">' + esc(pushFb.label) + '</span>' +
        '<span style="font-size:12.5px;color:var(--text-secondary)">' + esc(pushFb.detail) + '</span>' +
        '</div>';
    }

    return (
      '<section data-page="devices">' +
      '<div class="page-header">' +
      '<div><h1 class="page-title">' + t('设备与会话', 'Devices & Sessions') + '</h1><p class="page-sub">' + t('查看客户端连接地址、扫码配对，并管理所有已登录设备会话与推送通道测试', 'Share client host address & QR code, manage logged-in devices & test push delivery') + '</p></div>' +
      '<button type="button" class="btn btn-secondary btn-sm" id="devGoExecBtn">' + t('桌面 CUA 节点', 'Desktop CUA Nodes') + '</button>' +
      '</div>' +

      '<div class="card" style="margin-bottom:16px">' +
      '<div class="grid-2" style="align-items:center;gap:20px">' +
      '<div>' +
      '<div class="row" style="justify-content:space-between;align-items:center;margin-bottom:8px">' +
      '<h2 style="margin:0;font-size:16px">' + t('客户端连接地址', 'Client Host Address') + '</h2>' +
      '<button type="button" class="btn btn-secondary btn-xs" id="devGoUsersBtn">' + t('成员', 'Users') + '</button>' +
      '</div>' +
      '<p style="margin:0 0 14px;font-size:13px;color:var(--text-secondary)">' + t('客户端请使用管理员或成员账号密码登录', 'Clients should sign in with an admin or member username and password.') + '</p>' +
      '<div class="field-group">' +
      '<label class="field-label">' + t('Host 服务地址', 'Host URL') + '</label>' +
      '<div class="row" style="gap:8px;flex-wrap:nowrap">' +
      '<input class="input mono" style="flex:1;font-size:12.5px" readonly value="' + esc(hostOrigin) + '" id="clientHostUrlInput" />' +
      '<button type="button" class="btn btn-secondary btn-xs" id="copyHostUrlBtn">' + t('复制', 'Copy') + '</button>' +
      '</div>' +
      '</div>' +
      '<div class="field-group" style="margin-bottom:10px">' +
      '<label class="field-label">' + t('客户端唤起链接', 'Client Deep Link') + '</label>' +
      '<div class="row" style="gap:8px;flex-wrap:nowrap">' +
      '<input class="input mono" style="flex:1;font-size:12.5px" readonly value="' + esc(deepLink) + '" id="clientDeepLinkInput" />' +
      '<button type="button" class="btn btn-secondary btn-xs" id="copyDeepLinkBtn">' + t('复制', 'Copy') + '</button>' +
      '</div>' +
      '</div>' +
      '<div style="font-size:12px;color:var(--text-muted);line-height:1.45">' + t('支持局域网 / Tailscale / Tailcat 或反向代理公网地址；请确保手机或桌面端可访问该 Host。', 'Supports LAN / Tailscale / Tailcat or reverse-proxied public origins reachable by client devices.') + '</div>' +
      '</div>' +
      '<div style="display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px">' +
      '<div class="qr-box">' + opsRenderQrSafe(deepLink, hostOrigin, 148) + '</div>' +
      '<span style="font-size:12px;color:var(--text-secondary)">' + t('扫码一键填入 Host 地址', 'Scan to fill Host URL') + '</span>' +
      '</div>' +
      '</div>' +
      '</div>' +
      '<form class="card" id="harmonyPushForm">' +
      '<label class="field-label" for="harmonyPushFile">Huawei Push Kit · AGC JSON</label>' +
      '<div class="row"><input type="file" accept=".json,application/json" id="harmonyPushFile" />' +
      '<button class="btn btn-secondary btn-xs" type="submit">' + t('保存', 'Save') + '</button>' +
      '<button class="btn btn-secondary btn-xs" type="button" id="harmonyPushClear">' + t('移除配置', 'Remove configuration') + '</button>' +
      '<span id="harmonyPushStatus" aria-live="polite"></span></div></form>' +

      (function () {
        var tc = state.tailcatNet;
        if (!tc) return '';
        var tcLink = state.tailcatLink || '';
        var tcReady = tc.state === 'ready';
        var tcReason = String(tc.reason || '');
        var tcBadgeCls = 'badge-warning';
        var tcStateLabel = t('连接中', 'Connecting');
        if (tcReady) {
          tcBadgeCls = 'badge-success';
          tcStateLabel = t('已就绪', 'Ready');
        } else if (tc.state === 'disabled') {
          tcBadgeCls = 'badge-warning';
          tcStateLabel = t('已停用', 'Disabled');
        } else if (tcReason === 'missing_binary') {
          tcBadgeCls = 'badge-danger';
          tcStateLabel = t('缺少 helper 二进制', 'Missing Helper Binary');
        } else if (tcReason === 'external_dir_missing') {
          tcBadgeCls = 'badge-danger';
          tcStateLabel = t('外部状态目录不可用', 'External Dir Missing');
        } else if (tcReason === 'external_status_missing') {
          tcBadgeCls = 'badge-warning';
          tcStateLabel = t('外部节点未启动', 'External Node Not Started');
        } else if (tcReason === 'external_heartbeat_stale') {
          tcBadgeCls = 'badge-danger';
          tcStateLabel = t('外部心跳超时', 'Heartbeat Stale');
        } else if (tcReason === 'relay_unavailable') {
          tcBadgeCls = 'badge-danger';
          tcStateLabel = t('中继连接失败', 'Relay Unavailable');
        } else if (tcReason === 'helper_error' || tc.state === 'error') {
          tcBadgeCls = 'badge-danger';
          tcStateLabel = t('运行异常', 'Helper Error');
        } else if (tc.state === 'unavailable') {
          tcBadgeCls = 'badge-danger';
          tcStateLabel = t('不可用', 'Unavailable');
        } else if (tc.state === 'reconnecting') {
          tcBadgeCls = 'badge-danger';
          tcStateLabel = t('重连中', 'Reconnecting');
        }
        var tcModeBadge = tc.external
          ? '<span class="badge badge-info">' + t('外部宿主机托管', 'External Node') + '</span>'
          : '<span class="badge">' + t('内嵌模式', 'Embedded') + '</span>';
        var epList = Array.isArray(tc.endpoints) && tc.endpoints.length > 0
          ? '<div style="margin-top:8px;display:flex;gap:6px;flex-wrap:wrap">' + tc.endpoints.slice(0, 8).map(function (ep) { return '<span class="badge mono" style="font-size:11px" data-private>' + esc(ep) + '</span>'; }).join('') + '</div>'
          : '';
        var tcHintHtml = '';
        if (tcReason === 'missing_binary') {
          tcHintHtml = '<div style="margin-top:6px;font-size:11.5px;color:var(--text-secondary);line-height:1.5">' +
            t('内置模式：请将二进制挂载到 ', 'Embedded: mount binary to ') + '<code class="mono">/usr/local/bin/rokbot-tailcat</code>' +
            t(' 或设置 ', ' or set ') + '<code class="mono">ROKBOT_TAILCAT_BIN</code>' +
            t('；外置模式：在宿主机执行 ', '; External: run ') + '<code class="mono">npx rokbot tailcat install && npx rokbot tailcat start</code>' +
            t(' 并挂载 ', ' and mount ') + '<code class="mono">~/rokbot-tailcat/public:/tailcat-public:ro</code>' +
            '</div>';
        } else if (tcReason === 'external_dir_missing' || tcReason === 'external_status_missing') {
          tcHintHtml = '<div style="margin-top:6px;font-size:11.5px;color:var(--text-secondary);line-height:1.5">' +
            t('目录：', 'Directory: ') + '<code class="mono">' + esc(tc.externalDir || '/tailcat-public') + '</code> · ' +
            t('请确认 Docker 卷挂载 ', 'Verify Docker mount ') + '<code class="mono">~/rokbot-tailcat/public:/tailcat-public:ro</code>' +
            t(' 并在宿主机执行 ', ' and run ') + '<code class="mono">rokbot tailcat status</code> / <code class="mono">start</code>' +
            '</div>';
        } else if (tcReason === 'relay_unavailable') {
          tcHintHtml = '<div style="margin-top:6px;font-size:11.5px;color:var(--text-secondary);line-height:1.5">' +
            t('提示：当前网络若无法连接默认 DERP 中继，可在下方填写可用 Relay（如 ', 'Tip: if the default DERP relay is unreachable, set a custom Relay such as ') +
            '<code class="mono">tc304a.ipn.dev</code>' +
            t('）或自定义 HTTPS DERP Map URL。', ' or a custom HTTPS DERP Map URL.') +
            '</div>';
        }
        var linkBlock = tcLink
          ? '<div class="grid-2" style="gap:16px;align-items:center;margin-top:12px;padding-top:12px;border-top:1px solid var(--border-subtle)">' +
            '<div>' +
            '<div class="field-group" style="margin-bottom:8px"><label class="field-label">' + t('Tailcat 直连链接', 'Tailcat Link') + '</label>' +
            '<div class="row" style="gap:6px;flex-wrap:nowrap">' +
            '<input class="input mono" type="password" readonly id="tailcatLinkInput" style="flex:1;font-size:12px" value="' + esc(tcLink) + '" />' +
            '<button type="button" class="btn btn-secondary btn-xs" id="toggleTailcatLinkBtn">' + t('显示', 'Show') + '</button>' +
            '<button type="button" class="btn btn-secondary btn-xs" id="copyTailcatLinkBtn">' + t('复制', 'Copy') + '</button>' +
            '</div></div>' +
            (tc.publicKey ? '<div class="mono" style="font-size:11px;color:var(--text-muted)" data-private>PublicKey: ' + esc(tc.publicKey) + '</div>' : '') +
            epList +
            (tc.netcheck ? '<div class="mono" style="font-size:11px;color:var(--text-muted);margin-top:6px;word-break:break-all">' + esc(tc.netcheck) + '</div>' : '') +
            '</div>' +
            '<div style="display:flex;flex-direction:column;align-items:center;gap:6px"><div class="qr-box">' + opsRenderQrSafe(tcLink, '', 168) + '</div><span style="font-size:11.5px;color:var(--text-secondary)">' + t('扫码通过 Tailcat 直连', 'Scan for Tailcat P2P') + '</span></div>' +
            '</div>'
          : (tc.error || tcHintHtml ? '<div style="margin-top:10px;padding:9px 11px;border-radius:10px;background:var(--warning-bg);color:var(--warning);font-size:12px">' + (tc.error ? esc(tc.error) : '') + tcHintHtml + '</div>' : '');
        var disabledBinNote = (!tc.external && tc.state === 'disabled' && !tc.binaryAvailable)
          ? '<div style="margin-top:8px;font-size:11.5px;color:var(--text-muted)">' + t('提示：当前未检测到 rokbot-tailcat 二进制文件，启用前请先挂载或安装 helper。', 'Note: no rokbot-tailcat binary detected yet; mount or install the helper before enabling.') + '</div>'
          : '';
        var canEditRelay = !tc.external || Boolean(tc.relayEditable);
        var hasCustomRelay = Boolean((tc.relay && String(tc.relay).trim()) || (tc.derpMapURL && String(tc.derpMapURL).trim()));
        var relaySummaryText = hasCustomRelay
          ? (t('当前中继：自定义 ', 'Current relay: Custom ') + (tc.relay || tc.derpMapURL))
          : t('当前中继：默认 Tailscale DERP 中继', 'Current relay: Default Tailscale DERP');
        var relayStatusLine = '<div style="margin-top:10px;font-size:12px;color:var(--text-secondary)">' + esc(relaySummaryText) + '</div>';
        var disabledAttr = canEditRelay ? '' : ' disabled';
        var ctrlBlock =
          disabledBinNote +
          '<div class="grid-2" style="gap:10px;margin-top:12px;padding-top:12px;border-top:1px solid var(--border-subtle)">' +
          '<div class="field-group" style="margin-bottom:0"><label class="field-label">' + t('自定义中继服务 Relay (可选，host[:port])', 'Custom Relay (optional, host[:port])') + '</label><input class="input mono" id="tailcatRelayInput" value="' + esc(tc.relay || '') + '" placeholder="' + esc(t('留空使用默认 DERP，如 derp.example.com:443', 'Leave blank for default DERP, e.g. derp.example.com:443')) + '"' + disabledAttr + ' /></div>' +
          '<div class="field-group" style="margin-bottom:0"><label class="field-label">' + t('自定义 DERP Map URL (HTTPS，可选)', 'Custom DERP Map URL (HTTPS, optional)') + '</label><input class="input mono" id="tailcatDerpInput" value="' + esc(tc.derpMapURL || '') + '" placeholder="https://..."' + disabledAttr + ' /></div>' +
          '</div>' +
          (canEditRelay
            ? '<div class="row" style="justify-content:space-between;align-items:center;margin-top:10px;gap:8px;flex-wrap:wrap">' +
              '<span style="font-size:11.5px;color:var(--text-muted)">' + t('两项留空即使用默认 Tailscale DERP 中继；保存后将自动重启 Tailcat 节点。', 'Leave both blank to use the default Tailscale DERP map; saving automatically restarts the Tailcat node.') + '</span>' +
              '<div class="row" style="gap:6px">' +
              (hasCustomRelay ? '<button type="button" class="btn btn-secondary btn-xs" id="tailcatClearRelayBtn">' + t('清空自定义中继', 'Clear Relay') + '</button>' : '') +
              '<button type="button" class="btn btn-secondary btn-xs" id="tailcatRotateBtn">' + t('轮换链接', 'Rotate') + '</button>' +
              '<button type="button" class="btn btn-sm" id="tailcatSaveBtn">' + t('保存配置', 'Save') + '</button>' +
              '</div></div>'
            : '<div style="margin-top:10px;font-size:12px;color:var(--text-secondary);line-height:1.5">' +
              t('当前为只读挂载的外部 Tailcat 节点，请在宿主机终端执行 ', 'Read-only external Tailcat mount. Run on the host: ') +
              '<code class="mono">rokbot tailcat config --relay &lt;host:port&gt;</code>' +
              t(' 或 ', ' or ') +
              '<code class="mono">rokbot tailcat config --relay ""</code>' +
              t(' 管理中继配置。', ' to manage the relay.') +
              '</div>');
        return (
          '<div class="card" id="tailcatNetworkCard" style="margin-bottom:16px">' +
          '<div class="row" style="justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap">' +
          '<div class="row" style="gap:8px;align-items:center">' +
          '<strong style="font-size:15.5px">' + t('Tailcat P2P 直连网络', 'Tailcat P2P Direct Network') + '</strong>' +
          tcModeBadge +
          '<span class="badge ' + tcBadgeCls + '">' + esc(tcStateLabel) + '</span>' +
          '</div>' +
          '<div class="row" style="gap:8px;align-items:center">' +
          (tcLink ? '<button type="button" class="btn btn-secondary btn-xs" id="tailcatTestBtn">' + t('测试直连', 'Test P2P') + '</button>' : '') +
          switchHtml('tailcatEnabledToggle', Boolean(tc.enabled)) +
          '<button type="button" class="btn btn-ghost btn-xs" id="tailcatRefreshBtn">' + t('刷新', 'Refresh') + '</button>' +
          '</div></div>' +
          relayStatusLine +
          linkBlock +
          ctrlBlock +
          '</div>'
        );
      })() +

      '<div class="section-head" style="flex-wrap:wrap;gap:10px;align-items:center">' +
      '<span class="section-title">' + t('已登录设备与会话', 'Logged-in Devices & Sessions') + '</span>' +
      cleanupBtnsHtml +
      '</div>' +
      '<div style="margin-bottom:10px">' + filterBtnsHtml + '</div>' +
      '<div class="card-flush table-wrap" style="margin-bottom:18px"><table><thead><tr><th>' + t('设备名', 'Device') + '</th><th>' + t('所属用户', 'Owner') + '</th><th>' + t('平台', 'Platform') + '</th><th>' + t('客户端', 'Client') + '</th><th>' + t('最近活跃', 'Last Seen') + '</th><th>' + t('状态', 'Status') + '</th><th></th></tr></thead><tbody>' + (devRows || emptyMsgHtml) + '</tbody></table></div>' +

      '<div class="card" id="pushTestCard">' +
      '<div class="row" style="justify-content:space-between;align-items:center">' +
      '<div><div style="font-size:15px;font-weight:600">' + t('通知与推送测试', 'Notifications & Push Test') + '</div><div style="font-size:12.5px;color:var(--text-secondary);margin-top:2px">' + t('向当前管理员已绑定设备发送一条测试推送，验证 SSE / APNs / FCM 投递链路。', 'Send a test push notification to verify SSE / APNs / FCM delivery across devices.') + '</div></div>' +
      '<button type="button" class="btn btn-secondary btn-sm" id="testPushBtn">' + t('发送测试推送', 'Send Test Push') + '</button>' +
      '</div>' +
      pushFbHtml +
      '</div>' +
      '</section>'
    );
  }

  function bindDevicesEvents() {
    var pushForm = document.getElementById('harmonyPushForm');
    var pushStatus = document.getElementById('harmonyPushStatus');
    if (pushForm && pushStatus) {
      var showPushStatus = function (data) {
        pushStatus.textContent = data.configured ? t('已配置', 'Configured') : t('未配置', 'Unconfigured');
      };
      api('/harmony/push').then(showPushStatus).catch(function (e) { pushStatus.textContent = e.message; });
      var savePush = async function (account) {
        var buttons = pushForm.querySelectorAll('button');
        buttons.forEach(function (btn) { btn.disabled = true; });
        try {
          showPushStatus(await api('/harmony/push', { method: 'PUT', body: JSON.stringify({ serviceAccount: account }) }));
          pushForm.reset();
        } catch (e) { pushStatus.textContent = e.message; }
        finally { buttons.forEach(function (btn) { btn.disabled = false; }); }
      };
      pushForm.onsubmit = async function (e) {
        e.preventDefault();
        var file = document.getElementById('harmonyPushFile').files[0];
        if (!file || file.size > 32768) {
          pushStatus.textContent = t('请选择 AGC 服务账号 JSON', 'Select an AGC service account JSON file');
          return;
        }
        try { await savePush(JSON.parse(await file.text())); }
        catch (err) { pushStatus.textContent = t('无法读取 AGC JSON', 'Unable to read AGC JSON'); }
      };
      document.getElementById('harmonyPushClear').onclick = function () { void savePush(null); };
    }
    var cpHost = document.getElementById('copyHostUrlBtn');
    if (cpHost) cpHost.onclick = function () {
      var inp = document.getElementById('clientHostUrlInput');
      if (inp) copyText(inp.value);
    };

    var cpLink = document.getElementById('copyDeepLinkBtn');
    if (cpLink) cpLink.onclick = function () {
      var inp = document.getElementById('clientDeepLinkInput');
      if (inp) copyText(inp.value);
    };

    var goUsers = document.getElementById('devGoUsersBtn');
    if (goUsers) goUsers.onclick = function () { navigate('users'); };

    var goExec = document.getElementById('devGoExecBtn');
    if (goExec) goExec.onclick = function () { navigate('execution'); };

    var tcRefresh = document.getElementById('tailcatRefreshBtn');
    if (tcRefresh) tcRefresh.onclick = async function () {
      await loadDevices();
      renderPartial();
    };
    var tcToggleLink = document.getElementById('toggleTailcatLinkBtn');
    if (tcToggleLink) tcToggleLink.onclick = function () {
      var inp = document.getElementById('tailcatLinkInput');
      if (!inp) return;
      var show = inp.type === 'password';
      inp.type = show ? 'text' : 'password';
      tcToggleLink.textContent = show ? t('隐藏', 'Hide') : t('显示', 'Show');
    };
    var tcCopyLink = document.getElementById('copyTailcatLinkBtn');
    if (tcCopyLink) tcCopyLink.onclick = function () {
      var inp = document.getElementById('tailcatLinkInput');
      if (inp) copyText(inp.value);
    };
    var tcToggle = document.getElementById('tailcatEnabledToggle');
    if (tcToggle) tcToggle.onchange = async function () {
      try {
        await api('/network', { method: 'PUT', body: JSON.stringify({ enabled: Boolean(tcToggle.checked) }) });
        toast(tcToggle.checked ? t('Tailcat 已启用', 'Tailcat enabled') : t('Tailcat 已停用', 'Tailcat disabled'), 'success');
        await loadDevices();
        renderPartial();
      } catch (e) { toast(e.message, 'danger'); await loadDevices(); renderPartial(); }
    };
    var tcSave = document.getElementById('tailcatSaveBtn');
    if (tcSave) tcSave.onclick = async function () {
      var relayEl = document.getElementById('tailcatRelayInput');
      var derpEl = document.getElementById('tailcatDerpInput');
      var enEl = document.getElementById('tailcatEnabledToggle');
      tcSave.disabled = true;
      try {
        await api('/network', {
          method: 'PUT',
          body: JSON.stringify({
            enabled: enEl ? Boolean(enEl.checked) : true,
            relay: relayEl ? relayEl.value.trim() : '',
            derpMapURL: derpEl ? derpEl.value.trim() : ''
          })
        });
        toast(t('Tailcat 配置已保存', 'Tailcat config saved'), 'success');
        await loadDevices();
        renderPartial();
      } catch (e) { toast(e.message, 'danger'); tcSave.disabled = false; }
    };
    var tcClearRelay = document.getElementById('tailcatClearRelayBtn');
    if (tcClearRelay) tcClearRelay.onclick = async function () {
      var enEl = document.getElementById('tailcatEnabledToggle');
      tcClearRelay.disabled = true;
      try {
        await api('/network', {
          method: 'PUT',
          body: JSON.stringify({
            enabled: enEl ? Boolean(enEl.checked) : true,
            relay: '',
            derpMapURL: ''
          })
        });
        toast(t('已清空自定义中继，切换为默认 DERP', 'Custom relay cleared; switched to default DERP'), 'success');
        await loadDevices();
        renderPartial();
      } catch (e) { toast(e.message, 'danger'); tcClearRelay.disabled = false; }
    };
    var tcRotate = document.getElementById('tailcatRotateBtn');
    if (tcRotate) tcRotate.onclick = function () {
      confirmModal(
        t('轮换 Tailcat 身份与链接', 'Rotate Tailcat Link'),
        t('轮换后旧的 tailcat:// 链接将失效，已使用该链接的客户端需重新扫码。确认继续？', 'Rotating invalidates the current tailcat:// link. Continue?'),
        async function () {
          try {
            await api('/network', { method: 'PUT', body: JSON.stringify({ enabled: true, rotate: true }) });
            toast(t('已轮换 Tailcat 身份', 'Tailcat identity rotated'), 'success');
            await loadDevices();
            renderPartial();
          } catch (e) { toast(e.message, 'danger'); }
        },
        { danger: true, confirmLabel: t('确认轮换', 'Rotate') }
      );
    };
    var tcTest = document.getElementById('tailcatTestBtn');
    if (tcTest) tcTest.onclick = async function () {
      tcTest.disabled = true;
      try {
        var r = await api('/network/test', { method: 'POST', body: '{}' });
        toast(t('Tailcat 探测成功', 'Tailcat probe OK') + ' (' + (r.path || 'ok') + ', ' + (r.latencyMs || 0) + 'ms)', 'success');
      } catch (e) { toast(e.message, 'danger'); }
      finally { tcTest.disabled = false; }
    };

    var filterBtns = document.querySelectorAll('[data-dev-filter]');
    for (var fi = 0; fi < filterBtns.length; fi++) {
      filterBtns[fi].onclick = function () {
        state.devicesFilter = this.getAttribute('data-dev-filter') || 'active';
        renderPartial();
      };
    }

    var dedupBtn = document.getElementById('dedupDevicesBtn');
    if (dedupBtn) dedupBtn.onclick = async function () {
      dedupBtn.disabled = true;
      try {
        var r = await api('/devices/deduplicate', { method: 'POST', body: '{}' });
        toast(t('已清理 ', 'Removed ') + (r.removed || 0) + t(' 条重复设备记录', ' duplicate device(s)'), 'success');
        await loadDevices();
        renderPartial();
      } catch (e) { toast(e.message, 'danger'); }
      finally { dedupBtn.disabled = false; }
    };

    var cleanStaleBtn = document.getElementById('cleanStaleDevicesBtn');
    if (cleanStaleBtn) cleanStaleBtn.onclick = function () {
      confirmModal(
        t('清理长期离线会话', 'Clean Stale Offline Sessions'),
        t('确认撤销并清理所有超过 24 小时未活跃且当前不在线的历史会话？当前在线与 24 小时内活跃的设备不会受影响。', 'Revoke and remove all offline sessions inactive for over 24 hours? Online and recent devices stay active.'),
        async function () {
          try {
            var r = await api('/devices/cleanup', { method: 'POST', body: JSON.stringify({ mode: 'stale', olderThanHours: 24 }) });
            toast(t('已清理 ', 'Cleaned ') + (r.removed || 0) + t(' 条历史离线会话', ' stale session(s)'), 'success');
            await loadDevices();
            renderPartial();
          } catch (e) { toast(e.message, 'danger'); }
        },
        { danger: true, confirmLabel: t('确认清理', 'Clean Up') }
      );
    };

    var cleanRevBtn = document.getElementById('cleanRevokedDevicesBtn');
    if (cleanRevBtn) cleanRevBtn.onclick = async function () {
      cleanRevBtn.disabled = true;
      try {
        var r = await api('/devices/cleanup', { method: 'POST', body: JSON.stringify({ mode: 'revoked' }) });
        toast(t('已清空 ', 'Purged ') + (r.removed || 0) + t(' 条已吊销记录', ' revoked record(s)'), 'success');
        await loadDevices();
        renderPartial();
      } catch (e) { toast(e.message, 'danger'); }
      finally { cleanRevBtn.disabled = false; }
    };

    var delDevs = document.querySelectorAll('[data-del-dev]');
    for (var dj = 0; dj < delDevs.length; dj++) {
      delDevs[dj].onclick = async function () {
        var did = this.getAttribute('data-del-dev');
        try {
          await api('/devices/' + encodeURIComponent(did), { method: 'DELETE' });
          toast(t('记录已删除', 'Record deleted'), 'success');
          await loadDevices();
          renderPartial();
        } catch (e) { toast(e.message, 'danger'); }
      };
    }

    var revDevs = document.querySelectorAll('[data-revoke-dev]');
    for (var j = 0; j < revDevs.length; j++) {
      revDevs[j].onclick = function () {
        var did = this.getAttribute('data-revoke-dev');
        var dev = (state.devices || []).find(function (x) { return x.id === did; });
        confirmModal(
          t('撤销设备会话', 'Revoke Device Session'),
          t('确认吊销设备「', 'Revoke active session for "') + esc((dev && dev.deviceName) || did) + t('」？该设备将立即退出登录。', '"? The device will be signed out immediately.'),
          async function () {
            try {
              await api('/devices/' + encodeURIComponent(did) + '/revoke', { method: 'POST' });
              toast(t('会话已撤销', 'Session revoked'), 'success');
              await loadDevices();
              renderPartial();
            } catch (e) { toast(e.message, 'danger'); }
          },
          { danger: true, confirmLabel: t('确认撤销', 'Revoke') }
        );
      };
    }

    var testPushBtn = document.getElementById('testPushBtn');
    if (testPushBtn) testPushBtn.onclick = async function () {
      testPushBtn.disabled = true;
      try {
        var r = await api('/notifications/test', { method: 'POST', body: JSON.stringify({ bypassForeground: true }) });
        var count = 0;
        if (typeof r.deliveredCount === 'number') count = r.deliveredCount;
        else if (typeof r.sent === 'number') count = r.sent;
        else if (typeof r.count === 'number') count = r.count;
        else if (Array.isArray(r.pushResults)) count = r.pushResults.filter(function (x) { return x && x.ok !== false; }).length;
        else if (r.delivered) count = 1;
        state.pushTestFeedback = {
          ok: true,
          label: t('推送测试已发送', 'Test Push Sent'),
          detail: t('投递设备/通道数: ', 'Delivered count: ') + count + (r.provider ? (' · provider: ' + r.provider) : '')
        };
        toast(t('测试推送已发送（投递 ', 'Test push sent (delivered: ') + count + ')', 'success');
      } catch (e) {
        state.pushTestFeedback = {
          ok: false,
          label: t('发送失败', 'Failed'),
          detail: e.message || String(e)
        };
        toast(e.message, 'danger');
      } finally {
        testPushBtn.disabled = false;
        renderPartial();
      }
    };
  }
`;
