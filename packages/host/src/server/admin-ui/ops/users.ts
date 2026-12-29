export const ADMIN_UI_OPS_USERS_JS = `
  /* ========================== 4. USERS, INVITES & PROFILE PAGE ========================== */
  async function loadUsers() {
    opsEnsureState();
    var res = await Promise.all([
      api('/users'),
      api('/invites').catch(function () { return { invites: [] }; }),
      api('/boxes').catch(function () { return null; }),
      api('/tenant-box-policy').catch(function () { return null; })
    ]);
    state.users = res[0].users || [];
    state.invites = res[1].invites || [];
    if (res[2]) state.boxRegistry = res[2];
    if (res[3] && res[3].policy) state.tenantBoxPolicy = res[3].policy;
    else if (res[2] && res[2].tenantBoxPolicy) state.tenantBoxPolicy = res[2].tenantBoxPolicy;
  }

  function renderUsersPage() {
    opsEnsureState();
    var me = state.user || {};
    var meId = me.id;
    var regBoxes = (state.boxRegistry && state.boxRegistry.boxes) || [];
    var policy = state.tenantBoxPolicy || { mode: 'shared' };
    var rows = (state.users || []).map(function (u) {
      var roleBadge = u.role === 'admin'
        ? '<span class="badge badge-info">admin</span>'
        : '<span class="badge">member</span>';
      var uCfg = u.boxConfig || (state.boxRegistry && state.boxRegistry.userBoxes && state.boxRegistry.userBoxes[u.id]) || null;
      var boxSummary = t('跟随全局默认', 'Default');
      if (uCfg && (uCfg.enabled === false || uCfg.executionBoxId === 'none')) {
        boxSummary = t('无 Box', 'No Box');
      } else if (uCfg && uCfg.executionBoxId === 'host') {
        boxSummary = t('宿主机直跑', 'Host Direct');
      } else if (uCfg && uCfg.executionBoxId) {
        var foundBox = regBoxes.find(function (b) { return b.id === uCfg.executionBoxId; });
        boxSummary = (foundBox && foundBox.name) || uCfg.executionBoxId;
      }
      var presetLabel = (uCfg && uCfg.preset === 'high') ? t('4核8G', '4 vCPU / 8G') : t('2核4G', '2 vCPU / 4G');
      return (
        '<tr>' +
        '<td data-private><strong>' + esc(u.username) + '</strong></td>' +
        '<td>' + esc(u.displayName || u.username) + '</td>' +
        '<td>' + roleBadge + '</td>' +
        '<td><span class="badge">' + esc(boxSummary) + '</span> <span style="font-size:11.5px;color:var(--text-muted)">' + esc(presetLabel) + '</span></td>' +
        '<td>' + esc(fmtTime(u.createdAtMs)) + '</td>' +
        '<td><div class="row" style="gap:6px">' +
        '<button type="button" class="btn btn-secondary btn-xs" data-config-user-box="' + esc(u.id) + '">' + t('配置 Box', 'Box') + '</button>' +
        '<button type="button" class="btn btn-secondary btn-xs" data-edit-user="' + esc(u.id) + '">' + t('编辑', 'Edit') + '</button>' +
        '<button type="button" class="btn btn-secondary btn-xs" data-reset-pw="' + esc(u.id) + '">' + t('改密', 'Reset') + '</button>' +
        (u.id !== meId ? '<button type="button" class="btn btn-danger btn-xs" data-del-user="' + esc(u.id) + '">' + t('删除', 'Delete') + '</button>' : '') +
        '</div></td>' +
        '</tr>'
      );
    }).join('');

    var nowMs = Date.now();
    var inviteRows = (state.invites || []).map(function (inv) {
      var revoked = Boolean(inv.revokedAtMs);
      var expired = !revoked && inv.expiresAtMs && inv.expiresAtMs < nowMs;
      var exhausted = !revoked && !expired && inv.maxUses && Number(inv.uses || 0) >= Number(inv.maxUses);
      var stBadge = revoked
        ? '<span class="badge badge-danger">' + t('已撤销', 'Revoked') + '</span>'
        : (expired
          ? '<span class="badge badge-warning">' + t('已过期', 'Expired') + '</span>'
          : (exhausted
            ? '<span class="badge">' + t('已用完', 'Used') + '</span>'
            : '<span class="badge badge-success">' + t('有效', 'Active') + '</span>'));
      var active = !revoked && !expired && !exhausted;
      return (
        '<tr>' +
        '<td><strong>' + esc(inv.label || t('账号邀请', 'Account Invite')) + '</strong></td>' +
        '<td><span class="badge ' + (inv.role === 'admin' ? 'badge-info' : '') + '">' + esc(inv.role || 'member') + '</span></td>' +
        '<td class="mono">' + esc(String(inv.uses || 0)) + ' / ' + esc(String(inv.maxUses || 1)) + '</td>' +
        '<td>' + esc(fmtTime(inv.expiresAtMs)) + '</td>' +
        '<td>' + stBadge + '</td>' +
        '<td><div class="row" style="gap:6px">' +
        '<button type="button" class="btn btn-secondary btn-xs" data-copy-invite="' + esc(inv.token || '') + '">' + t('复制链接', 'Copy Link') + '</button>' +
        (active ? '<button type="button" class="btn btn-danger btn-xs" data-revoke-invite="' + esc(inv.id) + '">' + t('撤销', 'Revoke') + '</button>' : '') +
        '</div></td>' +
        '</tr>'
      );
    }).join('');

    return (
      '<section data-page="users">' +
      '<div class="page-header">' +
      '<div><h1 class="page-title">' + t('成员与权限', 'Users & Roles') + '</h1><p class="page-sub">' + t('创建主机管理员或普通成员账号、管理邀请链接与当前管理员个人资料', 'Manage accounts, invite links & your personal profile') + '</p></div>' +
      '</div>' +

      '<div class="card" id="tenantBoxPolicyBanner" style="margin-bottom:16px">' +
      '<div class="box-policy-banner">' +
      '<div><div class="row" style="gap:8px"><strong style="font-size:15px">' + t('多用户 Box 分配策略', 'Multi-User Box Policy') + '</strong><span class="badge badge-info">' + esc(opsPolicyModeLabel(policy.mode)) + '</span></div>' +
      '<div style="font-size:12.5px;color:var(--text-secondary);margin-top:3px">' + t('支持共享默认 Box、按用户独立专属 Box（本机 / 远程 / Instabox）与进阶池模式', 'Configure shared, per-user dedicated Box (local / remote / Instabox) or advanced pool mode') + '</div></div>' +
      '<button type="button" class="btn btn-secondary btn-sm" id="usersConfigPolicyBtn">' + t('配置 Box 策略', 'Configure Box Policy') + '</button>' +
      '</div></div>' +

      '<div class="card" style="margin-bottom:16px">' +
      '<div style="font-weight:600;margin-bottom:10px">' + t('创建新成员', 'Create User') + '</div>' +
      '<form id="newUserForm" class="row ops-inline-form">' +
      '<input class="input" id="newUserUsername" style="width:140px" placeholder="' + t('用户名', 'Username') + '" required />' +
      '<input class="input" id="newUserDisplay" style="width:140px" placeholder="' + t('显示名称', 'Display name') + '" />' +
      '<input class="input" id="newUserPassword" type="password" style="width:160px" placeholder="' + t('初始密码', 'Password') + '" required />' +
      '<select class="select" id="newUserRole" style="width:110px"><option value="member">member</option><option value="admin">admin</option></select>' +
      '<select class="select" id="newUserBoxId" style="width:170px">' + opsBuildBoxSelectOptions(regBoxes, 'default', { includeDefault: true, defaultLabel: t('默认 Box', 'Default Box') }) + '</select>' +
      '<select class="select" id="newUserBoxPreset" style="width:110px"><option value="standard">' + t('2核 4G', '2 vCPU / 4G') + '</option><option value="high">' + t('4核 8G', '4 vCPU / 8G') + '</option></select>' +
      '<button type="submit" class="btn btn-sm">' + t('创建', 'Create') + '</button>' +
      '</form>' +
      '</div>' +

      '<div class="card-flush table-wrap" style="margin-bottom:18px"><table><thead><tr><th>' + t('用户名', 'Username') + '</th><th>' + t('显示名称', 'Display Name') + '</th><th>' + t('角色', 'Role') + '</th><th>' + t('专属 Box / 配额', 'Box / Quota') + '</th><th>' + t('创建时间', 'Created') + '</th><th></th></tr></thead><tbody>' + (rows || '') + '</tbody></table></div>' +

      '<div class="card" style="margin-bottom:18px" id="invitesCard">' +
      '<div style="font-size:15px;font-weight:600;margin-bottom:4px">' + t('邀请链接管理', 'Invite Links') + '</div>' +
      '<div style="font-size:12.5px;color:var(--text-secondary);margin-bottom:12px">' + t('生成带有效期与使用次数上限的注册邀请链接，成员打开后即可自行设定密码加入。', 'Create time-limited invite links with max-use caps for self-service onboarding.') + '</div>' +
      '<form id="newInviteForm" class="row ops-inline-form" style="margin-bottom:14px">' +
      '<input class="input" id="invLabel" style="flex:1;min-width:160px" placeholder="' + t('备注名称（例如：设计团队）', 'Label (e.g. Design Team)') + '" />' +
      '<select class="select" id="invRole" style="width:116px"><option value="member">member</option><option value="admin">admin</option></select>' +
      '<input class="input" id="invTtlHours" type="number" min="1" max="720" value="72" style="width:110px" title="' + t('有效小时数', 'TTL Hours') + '" placeholder="72h" />' +
      '<input class="input" id="invMaxUses" type="number" min="1" max="100" value="1" style="width:100px" title="' + t('最大使用次数', 'Max Uses') + '" placeholder="1" />' +
      '<button type="submit" class="btn btn-sm">+ ' + t('生成邀请链接', 'Create Invite') + '</button>' +
      '</form>' +
      '<div class="table-wrap"><table><thead><tr><th>' + t('备注', 'Label') + '</th><th>' + t('角色', 'Role') + '</th><th>' + t('使用次数', 'Uses') + '</th><th>' + t('过期时间', 'Expires') + '</th><th>' + t('状态', 'Status') + '</th><th></th></tr></thead><tbody>' + (inviteRows || '<tr><td colspan="6" style="color:var(--text-muted)">' + t('暂无邀请链接', 'No invite links yet') + '</td></tr>') + '</tbody></table></div>' +
      '</div>' +

      '<div class="card" id="profileCard">' +
      '<div style="font-size:15px;font-weight:600;margin-bottom:4px">' + t('个人资料与密码修改', 'Profile & Password') + '</div>' +
      '<div style="font-size:12.5px;color:var(--text-secondary);margin-bottom:12px">' + t('更新当前登录管理员的显示名称或登录密码。', 'Update your display name and/or account password.') + '</div>' +
      '<form id="profileForm">' +
      '<div class="grid-2">' +
      '<div class="field-group"><label class="field-label">' + t('显示名称', 'Display Name') + '</label><input class="input" id="profDisplayName" value="' + esc(me.displayName || me.username || '') + '" /></div>' +
      '<div class="field-group"><label class="field-label">' + t('当前密码（修改密码时填写）', 'Current Password (when changing)') + '</label><input class="input" id="profCurrentPw" type="password" autocomplete="current-password" /></div>' +
      '<div class="field-group"><label class="field-label">' + t('新密码（留空不改）', 'New Password (optional)') + '</label><input class="input" id="profNewPw" type="password" autocomplete="new-password" minlength="4" maxlength="128" /></div>' +
      '<div class="field-group"><label class="field-label">' + t('确认新密码', 'Confirm New Password') + '</label><input class="input" id="profConfirmPw" type="password" autocomplete="new-password" minlength="4" maxlength="128" /></div>' +
      '</div>' +
      '<div class="row" style="justify-content:flex-end;margin-top:6px"><button type="submit" class="btn btn-sm" id="saveProfileBtn">' + t('保存资料', 'Save Profile') + '</button></div>' +
      '</form>' +
      '</div>' +
      '</section>'
    );
  }

  function bindUsersEvents() {
    var polBtn = document.getElementById('usersConfigPolicyBtn');
    if (polBtn) polBtn.onclick = function () {
      opsOpenTenantBoxPolicyModal(state.tenantBoxPolicy, async function () { await loadUsers(); renderPartial(); });
    };

    var cfgBoxBtns = document.querySelectorAll('[data-config-user-box]');
    for (var cb = 0; cb < cfgBoxBtns.length; cb++) {
      cfgBoxBtns[cb].onclick = function () {
        var uid = this.getAttribute('data-config-user-box');
        var u = (state.users || []).find(function (x) { return x.id === uid; });
        var boxes = (state.boxRegistry && state.boxRegistry.boxes) || [];
        if (u) opsOpenUserBoxModal(u, boxes, async function () { await loadUsers(); renderPartial(); });
      };
    }

    var form = document.getElementById('newUserForm');
    if (form) form.onsubmit = async function (e) {
      e.preventDefault();
      var chosenBoxId = document.getElementById('newUserBoxId') ? document.getElementById('newUserBoxId').value : 'default';
      var chosenPreset = document.getElementById('newUserBoxPreset') ? document.getElementById('newUserBoxPreset').value : 'standard';
      try {
        await api('/users', {
          method: 'POST',
          body: JSON.stringify({
            username: document.getElementById('newUserUsername').value.trim(),
            displayName: document.getElementById('newUserDisplay').value.trim() || undefined,
            password: document.getElementById('newUserPassword').value,
            role: document.getElementById('newUserRole').value,
            box: {
              executionBoxId: chosenBoxId,
              preset: chosenPreset,
              enabled: chosenBoxId !== 'none'
            }
          })
        });
        toast(t('成员创建成功', 'User created'), 'success');
        await loadUsers();
        renderPartial();
      } catch (err) { toast(err.message, 'danger'); }
    };

    var editBtns = document.querySelectorAll('[data-edit-user]');
    for (var i = 0; i < editBtns.length; i++) {
      editBtns[i].onclick = function () {
        var uid = this.getAttribute('data-edit-user');
        var u = (state.users || []).find(function (x) { return x.id === uid; });
        if (!u) return;
        var body =
          '<form id="editUserForm">' +
          '<div class="field-group"><label class="field-label">' + t('显示名称', 'Display Name') + '</label><input class="input" id="euDisplay" value="' + esc(u.displayName || u.username) + '" /></div>' +
          '<div class="field-group"><label class="field-label">' + t('角色', 'Role') + '</label><select class="select" id="euRole"><option value="member"' + (u.role === 'member' ? ' selected' : '') + '>member</option><option value="admin"' + (u.role === 'admin' ? ' selected' : '') + '>admin</option></select></div>' +
          '<div class="field-group"><label class="field-label">' + t('重置密码（留空不改）', 'New Password (optional)') + '</label><input class="input" id="euPassword" type="password" /></div>' +
          '<div class="row" style="justify-content:flex-end;margin-top:14px"><button type="submit" class="btn btn-sm">' + t('保存修改', 'Save') + '</button></div>' +
          '</form>';
        openModal(t('编辑成员: ', 'Edit User: ') + u.username, body, function (close) {
          document.getElementById('editUserForm').onsubmit = async function (ev) {
            ev.preventDefault();
            var payload = { displayName: document.getElementById('euDisplay').value.trim(), role: document.getElementById('euRole').value };
            var pw = document.getElementById('euPassword').value;
            if (pw) payload.password = pw;
            try {
              await api('/users/' + encodeURIComponent(uid), { method: 'PATCH', body: JSON.stringify(payload) });
              close();
              toast(t('成员信息已更新', 'User updated'), 'success');
              await loadUsers();
              renderPartial();
            } catch (err) { toast(err.message, 'danger'); }
          };
        });
      };
    }

    var resetBtns = document.querySelectorAll('[data-reset-pw]');
    for (var rp = 0; rp < resetBtns.length; rp++) {
      resetBtns[rp].onclick = function () {
        var uid = this.getAttribute('data-reset-pw');
        var u = (state.users || []).find(function (x) { return x.id === uid; });
        if (!u) return;
        var body =
          '<form id="resetPwForm">' +
          '<div class="field-group"><label class="field-label">' + t('新密码 (4..128 字符)', 'New Password (4..128 chars)') + '</label><input class="input" id="rpNewPw" type="password" minlength="4" maxlength="128" required /></div>' +
          '<div class="field-group"><label class="row" style="gap:8px;font-size:13px">' + switchHtml('rpRevokeDevices', false) + '<span>' + t('同时撤销该用户所有活跃设备会话', 'Also revoke all active device sessions') + '</span></label></div>' +
          '<div class="row" style="justify-content:flex-end;margin-top:14px"><button type="submit" class="btn btn-sm">' + t('确认重置密码', 'Reset Password') + '</button></div>' +
          '</form>';
        openModal(t('重置密码: ', 'Reset Password: ') + u.username, body, function (close) {
          document.getElementById('resetPwForm').onsubmit = async function (ev) {
            ev.preventDefault();
            var password = document.getElementById('rpNewPw').value;
            var revokeDevices = Boolean(document.getElementById('rpRevokeDevices') && document.getElementById('rpRevokeDevices').checked);
            try {
              await api('/users/' + encodeURIComponent(uid) + '/password', {
                method: 'POST',
                body: JSON.stringify({ password: password, revokeDevices: revokeDevices })
              });
              close();
              toast(t('密码已重置', 'Password reset'), 'success');
            } catch (err) { toast(err.message, 'danger'); }
          };
        });
      };
    }

    var delBtns = document.querySelectorAll('[data-del-user]');
    for (var j = 0; j < delBtns.length; j++) {
      delBtns[j].onclick = function () {
        var uid = this.getAttribute('data-del-user');
        var u = (state.users || []).find(function (x) { return x.id === uid; });
        confirmModal(
          t('删除成员账号', 'Delete User'),
          t('确认永久删除成员「', 'Permanently delete user "') + esc((u && u.username) || uid) + t('」？此操作不可撤销。', '"? This action cannot be undone.'),
          async function () {
            try {
              await api('/users/' + encodeURIComponent(uid), { method: 'DELETE' });
              toast(t('成员已删除', 'User deleted'), 'success');
              await loadUsers();
              renderPartial();
            } catch (err) { toast(err.message, 'danger'); }
          },
          { danger: true, confirmLabel: t('确认删除', 'Delete') }
        );
      };
    }

    var invForm = document.getElementById('newInviteForm');
    if (invForm) invForm.onsubmit = async function (e) {
      e.preventDefault();
      var label = (document.getElementById('invLabel') && document.getElementById('invLabel').value.trim()) || '';
      var role = (document.getElementById('invRole') && document.getElementById('invRole').value) || 'member';
      var ttlHours = Number((document.getElementById('invTtlHours') && document.getElementById('invTtlHours').value) || 72);
      var maxUses = Number((document.getElementById('invMaxUses') && document.getElementById('invMaxUses').value) || 1);
      try {
        var r = await api('/invites', {
          method: 'POST',
          body: JSON.stringify({ label: label || undefined, role: role, ttlHours: ttlHours, maxUses: maxUses })
        });
        var hostBase = (state.sessionMeta && state.sessionMeta.publicUrl) || window.location.origin;
        var inviteUrl = r.inviteUrl || (hostBase.replace(/\\/+$/, '') + '/invite/' + (r.invite && r.invite.token ? r.invite.token : ''));
        var body =
          '<p style="margin:0 0 12px;font-size:13px;color:var(--text-secondary)">' + t('将下方链接发送给受邀成员，对方打开即可注册账号。', 'Share this link so the invitee can create an account.') + '</p>' +
          '<div class="row" style="gap:8px;flex-wrap:nowrap;margin-bottom:14px">' +
          '<input class="input mono" id="createdInviteUrlInp" readonly value="' + esc(inviteUrl) + '" style="flex:1;font-size:12.5px" />' +
          '<button type="button" class="btn btn-sm" id="copyCreatedInviteBtn">' + t('复制', 'Copy') + '</button>' +
          '</div>' +
          '<div style="display:flex;justify-content:center"><div class="qr-box">' + opsRenderQrSafe(inviteUrl, '', 140) + '</div></div>';
        openModal(t('邀请链接已生成', 'Invite Link Created'), body, function () {
          var cb = document.getElementById('copyCreatedInviteBtn');
          if (cb) cb.onclick = function () { copyText(inviteUrl); };
        });
        await loadUsers();
        renderPartial();
      } catch (err) { toast(err.message, 'danger'); }
    };

    var copyInvBtns = document.querySelectorAll('[data-copy-invite]');
    for (var ci = 0; ci < copyInvBtns.length; ci++) {
      copyInvBtns[ci].onclick = function () {
        var token = this.getAttribute('data-copy-invite') || '';
        if (!token) return toast(t('邀请令牌不可用', 'Invite token unavailable'), 'danger');
        var hostBase = (state.sessionMeta && state.sessionMeta.publicUrl) || window.location.origin;
        copyText(hostBase.replace(/\\/+$/, '') + '/invite/' + token);
      };
    }

    var revInvBtns = document.querySelectorAll('[data-revoke-invite]');
    for (var ri = 0; ri < revInvBtns.length; ri++) {
      revInvBtns[ri].onclick = function () {
        var iid = this.getAttribute('data-revoke-invite');
        confirmModal(
          t('撤销邀请链接', 'Revoke Invite Link'),
          t('确认撤销该邀请链接？撤销后未注册成员将无法再使用此链接。', 'Revoke this invite link? Unused invitees will no longer be able to sign up with it.'),
          async function () {
            try {
              await api('/invites/' + encodeURIComponent(iid), { method: 'DELETE' });
              toast(t('邀请链接已撤销', 'Invite link revoked'), 'success');
              await loadUsers();
              renderPartial();
            } catch (err) { toast(err.message, 'danger'); }
          },
          { danger: true, confirmLabel: t('确认撤销', 'Revoke') }
        );
      };
    }

    var profForm = document.getElementById('profileForm');
    if (profForm) profForm.onsubmit = async function (e) {
      e.preventDefault();
      var displayName = (document.getElementById('profDisplayName') && document.getElementById('profDisplayName').value.trim()) || '';
      var currentPassword = (document.getElementById('profCurrentPw') && document.getElementById('profCurrentPw').value) || '';
      var newPassword = (document.getElementById('profNewPw') && document.getElementById('profNewPw').value) || '';
      var confirmPw = (document.getElementById('profConfirmPw') && document.getElementById('profConfirmPw').value) || '';
      if (newPassword && newPassword !== confirmPw) {
        return toast(t('两次输入的新密码不一致', 'New passwords do not match'), 'danger');
      }
      var payload = {};
      if (displayName) payload.displayName = displayName;
      if (newPassword) {
        payload.newPassword = newPassword;
        payload.password = newPassword;
        if (currentPassword) payload.currentPassword = currentPassword;
      }
      if (Object.keys(payload).length === 0) {
        return toast(t('请填写要更新的内容', 'Nothing to update'), 'danger');
      }
      var saveBtn = document.getElementById('saveProfileBtn');
      if (saveBtn) saveBtn.disabled = true;
      try {
        var r = await api('/profile', { method: 'PATCH', body: JSON.stringify(payload) });
        if (state.user) {
          state.user.displayName = (r && r.user && r.user.displayName) || (r && r.displayName) || displayName || state.user.displayName;
        }
        toast(t('个人资料已更新', 'Profile updated'), 'success');
        var cpEl = document.getElementById('profCurrentPw');
        var npEl = document.getElementById('profNewPw');
        var cfEl = document.getElementById('profConfirmPw');
        if (cpEl) cpEl.value = '';
        if (npEl) npEl.value = '';
        if (cfEl) cfEl.value = '';
        await loadUsers();
        renderPartial();
      } catch (err) {
        toast(err.message, 'danger');
      } finally {
        if (saveBtn) saveBtn.disabled = false;
      }
    };
  }
`;
