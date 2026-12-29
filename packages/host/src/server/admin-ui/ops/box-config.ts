export const ADMIN_UI_OPS_BOX_CONFIG_JS = `
  function opsOpenBoxModal(existing, onDone) {
    var isEdit = Boolean(existing && existing.id);
    var bx = existing || { kind: 'remote', name: '', enabled: true, hasDesktop: true, endpoint: { privateNetwork: false } };
    var ep = bx.endpoint || {};
    var body =
      '<form id="regBoxModalForm">' +
      '<div class="grid-2">' +
      '<div class="field-group"><label class="field-label">' + t('显示名称', 'Display Name') + '</label><input class="input" id="rbName" value="' + esc(bx.name || '') + '" placeholder="' + t('例如：东京节点 / 本机备用', 'e.g. Tokyo Node') + '" required /></div>' +
      '<div class="field-group"><label class="field-label">' + t('节点类型', 'Box Kind') + '</label><select class="select" id="rbKind"' + (bx.builtin ? ' disabled' : '') + '>' +
      '<option value="local"' + (bx.kind === 'local' ? ' selected' : '') + '>' + t('本机 Box (local)', 'Local Box (local)') + '</option>' +
      '<option value="remote"' + (bx.kind === 'remote' ? ' selected' : '') + '>' + t('远程执行节点 (remote)', 'Remote Node (remote)') + '</option>' +
      '<option value="instabox"' + (bx.kind === 'instabox' ? ' selected' : '') + '>' + t('Instabox 云电脑 (instabox)', 'Instabox Cloud (instabox)') + '</option>' +
      '</select></div>' +
      '</div>' +
      '<div class="field-group"><label class="field-label">' + t('节点地址 / Exec URL', 'Endpoint / Exec URL') + '</label><input class="input mono" id="rbExecUrl" value="' + esc(ep.execUrl || ep.url || '') + '" placeholder="https://18443-xxx.instabox.tech  or  http://127.0.0.1:1337" required /></div>' +
      '<div class="grid-2">' +
      '<div class="field-group"><label class="field-label">' + t('Window URL (可选)', 'Window URL (optional)') + '</label><input class="input mono" id="rbWindowUrl" value="' + esc(ep.windowUrl || '') + '" placeholder="http://127.0.0.1:1339" /></div>' +
      '<div class="field-group"><label class="field-label">' + t('Desktop VNC URL (可选)', 'Desktop VNC URL (optional)') + '</label><input class="input mono" id="rbDesktopVncUrl" value="' + esc(ep.desktopVncUrl || '') + '" placeholder="http://127.0.0.1:6080" /></div>' +
      '</div>' +
      '<div class="field-group"><label class="field-label">' + t('Fork VNC URL (可选)', 'Fork VNC URL (optional)') + '</label><input class="input mono" id="rbVncUrl" value="' + esc(ep.vncUrl || '') + '" placeholder="http://127.0.0.1:6081" /></div>' +
      '<div class="grid-2">' +
      '<div class="field-group"><label class="field-label">' + t('节点密钥 Token（留空保留）', 'Node Token (blank to keep)') + '</label><input class="input mono" type="password" id="rbToken" placeholder="' + (bx.hasToken ? '••••••••' : 'Bearer token') + '" /></div>' +
      '<div class="field-group"><label class="field-label">' + t('边缘 Cookie（Instabox 可选）', 'Edge Cookie (optional)') + '</label><input class="input mono" type="password" id="rbEdgeCookie" placeholder="' + (bx.hasEdgeCookie ? '••••••••' : '__Host-instabox_port_auth=...') + '" /></div>' +
      '</div>' +
      '<div class="row" style="gap:18px;margin:8px 0 14px;flex-wrap:wrap">' +
      '<label class="row" style="gap:8px;font-size:13px">' + switchHtml('rbEnabled', bx.enabled !== false) + '<span>' + t('启用节点', 'Enabled') + '</span></label>' +
      '<label class="row" style="gap:8px;font-size:13px">' + switchHtml('rbHasDesktop', bx.hasDesktop !== false) + '<span>' + t('支持桌面画面', 'Has Desktop') + '</span></label>' +
      '<label class="row" style="gap:8px;font-size:13px">' + switchHtml('rbPrivateNet', Boolean(ep.privateNetwork || bx.kind === 'local')) + '<span>' + t('内网 / Private HTTP', 'Private Network') + '</span></label>' +
      (!isEdit ? '<label class="row" style="gap:8px;font-size:13px">' + switchHtml('rbSetDefault', false) + '<span>' + t('设为全局默认', 'Set as Default') + '</span></label>' : '') +
      '</div>' +
      '<div class="row" style="justify-content:flex-end;gap:8px"><button type="submit" class="btn btn-sm">' + (isEdit ? t('保存修改', 'Save Changes') : t('注册 Box', 'Register Box')) + '</button></div>' +
      '</form>';

    openModal(isEdit ? t('编辑 Box 节点', 'Edit Box Node') : t('注册 Box 执行节点', 'Register Box Node'), body, function (close) {
      document.getElementById('regBoxModalForm').onsubmit = async function (ev) {
        ev.preventDefault();
        var rawKind = document.getElementById('rbKind').value;
        var rawExec = document.getElementById('rbExecUrl').value.trim();
        var payload = {
          name: document.getElementById('rbName').value.trim(),
          kind: rawKind,
          enabled: Boolean(document.getElementById('rbEnabled').checked),
          hasDesktop: Boolean(document.getElementById('rbHasDesktop').checked),
          endpoint: {
            url: (rawKind === 'instabox' || (rawKind === 'remote' && rawExec.indexOf(':1337') < 0)) ? rawExec : '',
            execUrl: rawExec,
            windowUrl: document.getElementById('rbWindowUrl').value.trim(),
            desktopVncUrl: document.getElementById('rbDesktopVncUrl').value.trim(),
            vncUrl: document.getElementById('rbVncUrl').value.trim(),
            privateNetwork: Boolean(document.getElementById('rbPrivateNet').checked)
          }
        };
        var tok = document.getElementById('rbToken').value.trim();
        if (tok) payload.endpoint.token = tok;
        var ck = document.getElementById('rbEdgeCookie').value.trim();
        if (ck) payload.endpoint.edgeCookie = ck;
        if (!isEdit && document.getElementById('rbSetDefault') && document.getElementById('rbSetDefault').checked) {
          payload.isDefault = true;
        }
        try {
          if (isEdit) {
            await api('/boxes/' + encodeURIComponent(bx.id), { method: 'PUT', body: JSON.stringify(payload) });
            toast(t('Box 节点已更新', 'Box updated'), 'success');
          } else {
            await api('/boxes', { method: 'POST', body: JSON.stringify(payload) });
            toast(t('Box 节点已注册', 'Box registered'), 'success');
          }
          close();
          if (onDone) await onDone();
        } catch (err) {
          toast(err.message, 'danger');
        }
      };
    });
  }

  function opsOpenUserBoxModal(user, boxes, onDone) {
    var cfg = (user && user.boxConfig) || {};
    var curBoxId = cfg.executionBoxId || 'default';
    var preset = cfg.preset || 'standard';
    var idleMin = cfg.idleStopMinutes || 30;
    var enabled = cfg.enabled !== false;
    var dedicatedHost = cfg.dedicatedHost || '';
    var body =
      '<form id="userBoxModalForm">' +
      '<div class="field-group"><label class="field-label">' + t('分配给该用户的 Box', 'Assigned Box') + '</label>' +
      '<select class="select" id="ubBoxId">' + opsBuildBoxSelectOptions(boxes, curBoxId, { includeDefault: true, defaultLabel: t('跟随全局默认 Box', 'Follow Global Default') }) + '</select></div>' +
      '<div class="grid-2">' +
      '<div class="field-group"><label class="field-label">' + t('资源规格配额', 'Quota Preset') + '</label>' +
      '<select class="select" id="ubPreset">' +
      '<option value="standard"' + (preset === 'standard' ? ' selected' : '') + '>' + t('2核 4G (standard)', '2 vCPU / 4G (standard)') + '</option>' +
      '<option value="high"' + (preset === 'high' ? ' selected' : '') + '>' + t('4核 8G (high)', '4 vCPU / 8G (high)') + '</option>' +
      '</select></div>' +
      '<div class="field-group"><label class="field-label">' + t('空闲自动停止（分钟）', 'Idle Stop (min)') + '</label>' +
      '<input class="input" id="ubIdle" type="number" min="5" max="1440" value="' + esc(String(idleMin)) + '" required /></div>' +
      '</div>' +
      '<div class="field-group"><label class="field-label">' + t('独立主机地址覆盖（可选）', 'Dedicated Host URL Override (optional)') + '</label>' +
      '<input class="input mono" id="ubDedicatedHost" value="' + esc(dedicatedHost) + '" placeholder="https://box-alice.internal:18443" /></div>' +
      '<div class="row" style="justify-content:space-between;margin:10px 0 16px">' +
      '<div><div style="font-size:13px;font-weight:600">' + t('允许该用户使用 Box', 'Allow Box for User') + '</div><div style="font-size:11.5px;color:var(--text-muted)">' + t('关闭后该用户的 Bot 将以无 Box 模式运行', 'When disabled, this user bots run in no-box mode') + '</div></div>' +
      switchHtml('ubEnabled', enabled) +
      '</div>' +
      '<div class="row" style="justify-content:space-between">' +
      '<button type="button" class="btn btn-secondary btn-sm" id="ubResetBtn">' + t('重置为全局默认', 'Reset to Default') + '</button>' +
      '<button type="submit" class="btn btn-sm">' + t('保存用户 Box 配置', 'Save User Box') + '</button>' +
      '</div>' +
      '</form>';

    openModal(t('配置用户 Box：', 'User Box Config: ') + (user.displayName || user.username), body, function (close) {
      document.getElementById('ubResetBtn').onclick = async function () {
        try {
          await api('/users/' + encodeURIComponent(user.id) + '/box', { method: 'DELETE' });
          close();
          toast(t('已恢复为全局默认 Box', 'Reset to global default'), 'success');
          if (onDone) await onDone();
        } catch (err) { toast(err.message, 'danger'); }
      };
      document.getElementById('userBoxModalForm').onsubmit = async function (ev) {
        ev.preventDefault();
        var payload = {
          executionBoxId: document.getElementById('ubBoxId').value,
          preset: document.getElementById('ubPreset').value,
          idleStopMinutes: Number(document.getElementById('ubIdle').value || 30),
          enabled: Boolean(document.getElementById('ubEnabled').checked),
          dedicatedHost: document.getElementById('ubDedicatedHost').value.trim()
        };
        try {
          await api('/users/' + encodeURIComponent(user.id) + '/box', { method: 'PUT', body: JSON.stringify(payload) });
          close();
          toast(t('用户 Box 配置已保存', 'User Box config saved'), 'success');
          if (onDone) await onDone();
        } catch (err) { toast(err.message, 'danger'); }
      };
    });
  }

  function opsOpenBotWorkspaceModal(agent, currentWorkspaceDir, boxConfig, onDone) {
    var bc = (boxConfig && boxConfig.config) || {};
    var wsBase = bc.hostWorkspaceDir || '';
    var isoMode = bc.hostWorkspaceIsolation === 'isolated' ? 'isolated' : 'shared';
    var extraRoots = Array.isArray(bc.hostAllowedRoots) ? bc.hostAllowedRoots : [];
    var placeholder = (wsBase || '/path/to/host-workspace') + '/' + (agent.id || 'bot');
    var infoHtml =
      '<div style="font-size:12px;color:var(--text-secondary);line-height:1.5;margin-bottom:12px;padding:10px 12px;border-radius:10px;background:var(--bg-surface-2);border:1px solid var(--border-subtle)">' +
      '<div>' + t('当前隔离模式：', 'Isolation mode: ') + '<span class="mono">' + esc(isoMode) + '</span></div>' +
      '<div>' + t('全局工作目录：', 'Global workspace dir: ') + '<span class="mono">' + esc(wsBase || t('未设置', 'unset')) + '</span></div>' +
      (extraRoots.length > 0 ? '<div>' + t('允许的额外根目录：', 'Allowed extra roots: ') + '<span class="mono">' + esc(extraRoots.join(':')) + '</span></div>' : '') +
      '</div>';
    var body =
      '<form id="botWsModalForm">' +
      infoHtml +
      '<div class="field-group"><label class="field-label">' + t('显式工作目录覆盖（绝对路径）', 'Explicit Workspace Override (absolute path)') + '</label>' +
      '<input class="input mono" id="bwWorkspaceDir" value="' + esc(currentWorkspaceDir || '') + '" placeholder="' + esc(placeholder) + '" /></div>' +
      '<p style="margin:-4px 0 16px;font-size:11.5px;color:var(--text-muted);line-height:1.5">' +
      t('必须是位于宿主工作目录或允许的额外根目录内的绝对路径，禁止包含 <code>..</code>，不能指向其他 Bot 的默认隔离目录或共享根目录本身。设置显式覆盖后，即使全局处于 <code>shared</code> 模式，该 Bot 的允许根目录也会收敛到该目录。', 'Must be an absolute path inside hostWorkspaceDir or hostAllowedRoots, without <code>..</code>, and cannot point to another Bot default isolated directory or the shared root itself. Setting an override narrows this Bot allowed roots even when global mode is <code>shared</code>.') +
      '</p>' +
      '<p style="margin:-10px 0 16px;font-size:11.5px;color:var(--text-muted);line-height:1.5">' +
      t('默认情况下，文件工具和前后台命令只能读写授权目录。命令通过 Seatbelt 或 bubblewrap 运行，可读取系统运行库，临时文件保存在 Bot 主目录。沙箱不可用时将拒绝执行。仅在可信主机上使用 <code>ROKBOT_HOST_SANDBOX=0</code> 关闭命令隔离或启用完整文件系统访问。', 'File tools and foreground and background commands default to the permitted directories. Commands use Seatbelt or bubblewrap, can read system runtimes and store temporary files in the bot home. Execution is denied if the sandbox is unavailable. Only on trusted hosts, disable command isolation with <code>ROKBOT_HOST_SANDBOX=0</code> or enable full filesystem access.') +
      '</p>' +
      '<div class="row" style="justify-content:space-between">' +
      '<button type="button" class="btn btn-secondary btn-sm" id="bwClearBtn">' + t('清除覆盖', 'Clear Override') + '</button>' +
      '<button type="submit" class="btn btn-sm">' + t('保存工作目录', 'Save Workspace Dir') + '</button>' +
      '</div>' +
      '</form>';

    openModal(t('配置 Bot 工作目录：', 'Bot Workspace Override: ') + (agent.name || agent.id), body, function (close) {
      document.getElementById('bwClearBtn').onclick = async function () {
        try {
          await api('/bots/' + encodeURIComponent(agent.id) + '/box', {
            method: 'PUT',
            body: JSON.stringify({ workspaceDir: null })
          });
          close();
          toast(t('已清除 Bot 工作目录覆盖', 'Cleared Bot workspace override'), 'success');
          if (onDone) await onDone();
        } catch (err) { toast(err.message, 'danger'); }
      };
      document.getElementById('botWsModalForm').onsubmit = async function (ev) {
        ev.preventDefault();
        var val = document.getElementById('bwWorkspaceDir').value.trim();
        try {
          await api('/bots/' + encodeURIComponent(agent.id) + '/box', {
            method: 'PUT',
            body: JSON.stringify({ workspaceDir: val || null })
          });
          close();
          toast(val ? t('Bot 工作目录覆盖已保存', 'Bot workspace override saved') : t('已清除 Bot 工作目录覆盖', 'Cleared Bot workspace override'), 'success');
          if (onDone) await onDone();
        } catch (err) { toast(err.message, 'danger'); }
      };
    });
  }

  function opsOpenTenantBoxPolicyModal(policy, onDone) {
    var p = policy || {
      mode: 'shared',
      shared: { image: 'rokbot/box-native:local', cpuLimit: 4, memoryMb: 8192, idleStopMinutes: 60 },
      perUser: { defaultPreset: 'standard', maxRunning: 8 },
      advanced: { provider: 'local-docker', externalUrl: '', pool: { maxContainers: 8, defaultPreset: 'standard' }, perUserOverrides: {} }
    };
    var body =
      '<form id="tenantBoxPolicyForm">' +
      '<div class="field-group"><label class="field-label">' + t('多用户 Box 分配模式', 'Multi-User Box Mode') + '</label>' +
      '<select class="select" id="tbpMode">' +
      '<option value="shared"' + (p.mode === 'shared' ? ' selected' : '') + '>' + t('共享模式（多用户共用默认 Box）', 'Shared Default Box') + '</option>' +
      '<option value="per-user"' + (p.mode === 'per-user' ? ' selected' : '') + '>' + t('每用户独立模式（支持按用户专属绑定与配额）', 'Per-User Dedicated Box') + '</option>' +
      '<option value="advanced"' + (p.mode === 'advanced' ? ' selected' : '') + '>' + t('进阶模式（容器池 / 外部管理 / 用户覆盖）', 'Advanced Pool / External Manager') + '</option>' +
      '</select></div>' +
      '<div id="tbpPanelShared" style="' + (p.mode === 'shared' ? '' : 'display:none') + '">' +
      '<div class="grid-2">' +
      '<div class="field-group"><label class="field-label">' + t('共享 Box 镜像', 'Shared Image') + '</label><input class="input mono" id="tbpSharedImage" value="' + esc((p.shared && p.shared.image) || '') + '" /></div>' +
      '<div class="field-group"><label class="field-label">' + t('CPU 核心上限', 'CPU Limit') + '</label><input class="input" id="tbpSharedCpu" type="number" step="0.5" min="0.5" max="64" value="' + esc(String((p.shared && p.shared.cpuLimit) || 4)) + '" /></div>' +
      '<div class="field-group"><label class="field-label">' + t('内存上限 (MiB)', 'Memory (MiB)') + '</label><input class="input" id="tbpSharedMem" type="number" step="256" min="512" max="131072" value="' + esc(String((p.shared && p.shared.memoryMb) || 8192)) + '" /></div>' +
      '<div class="field-group"><label class="field-label">' + t('空闲停止 (分钟)', 'Idle Stop (min)') + '</label><input class="input" id="tbpSharedIdle" type="number" min="5" max="1440" value="' + esc(String((p.shared && p.shared.idleStopMinutes) || 60)) + '" /></div>' +
      '</div></div>' +
      '<div id="tbpPanelPerUser" style="' + (p.mode === 'per-user' ? '' : 'display:none') + '">' +
      '<div class="grid-2">' +
      '<div class="field-group"><label class="field-label">' + t('默认规格预设', 'Default Preset') + '</label><select class="select" id="tbpPerUserPreset">' +
      '<option value="standard"' + ((p.perUser && p.perUser.defaultPreset) === 'standard' ? ' selected' : '') + '>' + t('2核 4G (standard)', '2 vCPU / 4G (standard)') + '</option>' +
      '<option value="high"' + ((p.perUser && p.perUser.defaultPreset) === 'high' ? ' selected' : '') + '>' + t('4核 8G (high)', '4 vCPU / 8G (high)') + '</option>' +
      '</select></div>' +
      '<div class="field-group"><label class="field-label">' + t('同时运行上限', 'Max Running') + '</label><input class="input" id="tbpPerUserMax" type="number" min="1" max="256" value="' + esc(String((p.perUser && p.perUser.maxRunning) || 8)) + '" /></div>' +
      '</div></div>' +
      '<div id="tbpPanelAdvanced" style="' + (p.mode === 'advanced' ? '' : 'display:none') + '">' +
      '<div class="grid-2">' +
      '<div class="field-group"><label class="field-label">' + t('池提供方', 'Provider') + '</label><select class="select" id="tbpAdvProvider">' +
      '<option value="local-docker"' + ((p.advanced && p.advanced.provider) !== 'external' ? ' selected' : '') + '>local-docker</option>' +
      '<option value="external"' + ((p.advanced && p.advanced.provider) === 'external' ? ' selected' : '') + '>external</option>' +
      '</select></div>' +
      '<div class="field-group"><label class="field-label">' + t('池上限 (maxContainers)', 'Pool Max') + '</label><input class="input" id="tbpAdvMax" type="number" min="1" max="256" value="' + esc(String((p.advanced && p.advanced.pool && p.advanced.pool.maxContainers) || 8)) + '" /></div>' +
      '</div>' +
      '<div class="field-group"><label class="field-label">' + t('外部管理服务 URL (externalUrl)', 'External URL') + '</label><input class="input mono" id="tbpAdvUrl" value="' + esc((p.advanced && p.advanced.externalUrl) || '') + '" placeholder="https://box-manager.internal:9100" /></div>' +
      '<div class="field-group"><label class="field-label">' + t('默认池规格预设', 'Pool Default Preset') + '</label><select class="select" id="tbpAdvPreset">' +
      '<option value="standard"' + ((p.advanced && p.advanced.pool && p.advanced.pool.defaultPreset) === 'standard' ? ' selected' : '') + '>' + t('2核 4G (standard)', '2 vCPU / 4G (standard)') + '</option>' +
      '<option value="high"' + ((p.advanced && p.advanced.pool && p.advanced.pool.defaultPreset) === 'high' ? ' selected' : '') + '>' + t('4核 8G (high)', '4 vCPU / 8G (high)') + '</option>' +
      '</select></div>' +
      '</div>' +
      '<div class="row" style="justify-content:flex-end;margin-top:14px"><button type="submit" class="btn btn-sm">' + t('保存分配策略', 'Save Policy') + '</button></div>' +
      '</form>';

    openModal(t('多用户 Box 分配策略', 'Multi-User Box Policy'), body, function (close) {
      var modeSel = document.getElementById('tbpMode');
      function syncPanels() {
        var m = modeSel.value;
        document.getElementById('tbpPanelShared').style.display = m === 'shared' ? '' : 'none';
        document.getElementById('tbpPanelPerUser').style.display = m === 'per-user' ? '' : 'none';
        document.getElementById('tbpPanelAdvanced').style.display = m === 'advanced' ? '' : 'none';
      }
      modeSel.onchange = syncPanels;
      document.getElementById('tenantBoxPolicyForm').onsubmit = async function (ev) {
        ev.preventDefault();
        var payload = {
          mode: modeSel.value,
          shared: {
            image: document.getElementById('tbpSharedImage').value.trim(),
            cpuLimit: Number(document.getElementById('tbpSharedCpu').value || 4),
            memoryMb: Number(document.getElementById('tbpSharedMem').value || 8192),
            idleStopMinutes: Number(document.getElementById('tbpSharedIdle').value || 60)
          },
          perUser: {
            defaultPreset: document.getElementById('tbpPerUserPreset').value,
            maxRunning: Number(document.getElementById('tbpPerUserMax').value || 8)
          },
          advanced: {
            provider: document.getElementById('tbpAdvProvider').value,
            externalUrl: document.getElementById('tbpAdvUrl').value.trim() || null,
            pool: {
              maxContainers: Number(document.getElementById('tbpAdvMax').value || 8),
              defaultPreset: document.getElementById('tbpAdvPreset').value
            }
          }
        };
        try {
          await api('/tenant-box-policy', { method: 'PUT', body: JSON.stringify(payload) });
          close();
          toast(t('多用户 Box 分配策略已更新', 'Tenant box policy updated'), 'success');
          if (onDone) await onDone();
        } catch (err) { toast(err.message, 'danger'); }
      };
    });
  }

  function opsBuildBoxDraft(boxConfig, diag) {
    var bc = (boxConfig && boxConfig.config) || {};
    var d = diag || {};
    var mode = (boxConfig && boxConfig.mode) || bc.mode || d.boxMode || 'local';
    if (mode !== 'none' && mode !== 'host' && mode !== 'local' && mode !== 'remote') mode = 'local';
    return {
      mode: mode,
      hostWorkspaceDir: bc.hostWorkspaceDir || '',
      hostWorkspaceIsolation: bc.hostWorkspaceIsolation === 'isolated' ? 'isolated' : 'shared',
      hostAllowedRoots: Array.isArray(bc.hostAllowedRoots) ? bc.hostAllowedRoots.join(':') : (bc.hostAllowedRoots || ''),
      hostVncUrl: bc.hostVncUrl || '',
      hostVncUsername: bc.hostVncUsername || '',
      hostVncPassword: '',
      hasHostVncPassword: Boolean(bc.hasHostVncPassword),
      hostGuiEnabled: bc.hostGuiEnabled !== false,
      hostFullFs: Boolean(bc.hostFullFs),
      remoteExecUrl: bc.remoteExecUrl || '',
      remoteWindowUrl: bc.remoteWindowUrl || '',
      remoteVncUrl: bc.remoteVncUrl || '',
      remoteDesktopVncUrl: bc.remoteDesktopVncUrl || '',
      remoteToken: '',
      hasRemoteToken: Boolean(bc.hasRemoteToken)
    };
  }

  function opsSyncBoxDraftFromDom() {
    if (!state.execBoxDraft) return;
    var el;
    el = document.getElementById('boxHostWorkspace');
    if (el) state.execBoxDraft.hostWorkspaceDir = el.value;
    el = document.getElementById('boxHostWorkspaceIsolation');
    if (el) state.execBoxDraft.hostWorkspaceIsolation = el.checked ? 'isolated' : 'shared';
    el = document.getElementById('boxHostRoots');
    if (el) state.execBoxDraft.hostAllowedRoots = el.value;
    el = document.getElementById('boxHostVncUrl');
    if (el) state.execBoxDraft.hostVncUrl = el.value;
    el = document.getElementById('boxHostVncUsername');
    if (el) state.execBoxDraft.hostVncUsername = el.value;
    el = document.getElementById('boxHostVncPassword');
    if (el) state.execBoxDraft.hostVncPassword = el.value;
    el = document.getElementById('boxHostGuiEnabled');
    if (el) state.execBoxDraft.hostGuiEnabled = Boolean(el.checked);
    el = document.getElementById('boxHostFullFs');
    if (el) state.execBoxDraft.hostFullFs = Boolean(el.checked);
    el = document.getElementById('boxRemoteExecUrl');
    if (el) state.execBoxDraft.remoteExecUrl = el.value;
    el = document.getElementById('boxRemoteWindowUrl');
    if (el) state.execBoxDraft.remoteWindowUrl = el.value;
    el = document.getElementById('boxRemoteVncUrl');
    if (el) state.execBoxDraft.remoteVncUrl = el.value;
    el = document.getElementById('boxRemoteDesktopVncUrl');
    if (el) state.execBoxDraft.remoteDesktopVncUrl = el.value;
    el = document.getElementById('boxRemoteToken');
    if (el) state.execBoxDraft.remoteToken = el.value;
  }
`;
