// Appended to the original General module. The dialog uses the original modal,
// focus manager, close button, typography, inputs and action buttons.
import { S as RokDialogParts } from './index-wlkGG389.js';
function RokRealtimeVoiceSettings() {
  const [enabled, setEnabled] = Q.useState(false), [busy, setBusy] = Q.useState(true), [error, setError] = Q.useState('');
  Q.useEffect(() => {
    let alive = true;
    void window.localBot.getVoicePreference().then(value => { if (alive) { setEnabled(value === true); setBusy(false); } }).catch(() => { if (alive) setError(rokText('无法读取设置', 'Could not load setting')); });
    const release = window.localBot.onVoicePreferenceChanged(value => { if (alive) setEnabled(value === true); });
    return () => { alive = false; release(); };
  }, []);
  const toggle = async () => {
    setBusy(true); setError('');
    try { setEnabled(await window.localBot.setVoicePreference(!enabled)); }
    catch { setError(rokText('无法保存设置', 'Could not save setting')); }
    finally { setBusy(false); }
  };
  return l.jsx(ge, { title: rokText('语音', 'Voice'), children: l.jsx(ee, {
    anchorId: null, label: rokText('实时语音（实验性）', 'Realtime voice (Experimental)'), description: error || null, variant: 'card',
    children: l.jsx(Re, { isChecked: enabled, isDisabled: busy, label: rokText('实时语音（实验性）', 'Realtime voice (Experimental)'), onToggle: toggle, size: 'md' }),
  }) });
}
const rokInputClass = 'sand-9f619 sand-h8yej3 sand-dj266r sand-14z9mp sand-at24cr sand-1lziwak sand-1yrsyyn sand-2vl965 sand-10b6aqq sand-e2zdcy sand-mkeg23 sand-1y0btm7 sand-17tbahu sand-vk9egn sand-ur7f20 sand-10e981r sand-tyxrsu sand-jb2p0i sand-fc7y3v sand-1yxxptd sand-1t137rt sand-1h7ufjq';
const rokConnectionStyles = `
.rok-host-dialog{width:min(440px,calc(100vw - 32px))!important;max-width:calc(100vw - 32px)!important;height:auto!important;max-height:calc(100vh - 32px);overflow:auto}
.rok-host-dialog .rok-host-content{padding:30px;min-width:0;display:grid;gap:24px}
.rok-host-dialog header{display:grid;gap:10px;text-align:left}
.rok-host-dialog .rok-host-brand{display:flex;align-items:center;justify-content:space-between;margin-bottom:6px}
.rok-host-dialog .rok-host-brand img{display:block;width:44px;height:44px}
.rok-host-dialog .sand-dialog__title{font-size:24px;line-height:1.25;letter-spacing:-.45px;text-align:left}
.rok-host-dialog .sand-dialog__description{font-size:13px;line-height:1.5;text-align:left}
.rok-host-identity{display:flex;align-items:center;gap:16px;min-width:0;padding:2px 0 4px}
.rok-host-avatar{width:64px;height:64px;border-radius:50%;flex:0 0 64px;object-fit:cover;background:color-mix(in srgb,currentColor 7%,transparent)}
.rok-host-avatar-fallback{display:grid;place-items:center;font-size:25px;font-weight:500}
.rok-host-person{min-width:0;display:grid;gap:7px}
.rok-host-person strong{font-size:21px;line-height:1.25;letter-spacing:-.4px;font-weight:550;overflow-wrap:anywhere}
.rok-host-person span{font-size:12px;opacity:.5}
.rok-host-details{padding:16px;border:1px solid color-mix(in srgb,currentColor 10%,transparent);background:color-mix(in srgb,currentColor 3%,transparent);border-radius:14px;display:grid;gap:14px;min-width:0}
.rok-host-detail{display:flex;align-items:baseline;justify-content:space-between;gap:18px;min-width:0;font-size:13px;line-height:1.5}
.rok-host-detail>span:first-child{opacity:.55;flex-shrink:0}
.rok-host-detail>span:last-child{text-align:right;overflow-wrap:anywhere;min-width:0}
.rok-host-status{display:inline-flex;align-items:center;gap:7px}
.rok-host-status:before{content:'';width:6px;height:6px;border-radius:50%;background:#b49a60;flex-shrink:0}
.rok-host-status[data-online=true]:before{background:#62ad87}
.rok-host-paired-actions{justify-content:space-between!important;margin-top:2px!important}
.rok-host-fields{display:grid;gap:20px;min-width:0}
.rok-host-fields label{display:grid;gap:8px;font-size:13px;min-width:0}
.rok-host-fields input{min-width:0;width:100%;height:44px;padding:10px 12px;font-size:14px}
.rok-host-error{color:var(--sand-text-error,#df6464);margin:0;font-size:13px;line-height:1.5;overflow-wrap:anywhere}
.rok-host-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:0;flex-wrap:wrap}
.rok-account-pill{display:inline-flex;align-items:center;padding:1px 7px;border-radius:999px;font-size:11px;line-height:1.4;border:1px solid color-mix(in srgb,currentColor 18%,transparent);opacity:.85}
.rok-host-summary-card{padding:16px;border:1px solid color-mix(in srgb,currentColor 10%,transparent);background:color-mix(in srgb,currentColor 3%,transparent);border-radius:14px;display:grid;gap:14px;min-width:0}
.rok-host-person-meta{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:12px;opacity:.75}
.rok-host-accounts-head{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}
.rok-host-accounts-head>span{font-size:13px;font-weight:550;opacity:.85}
.rok-host-account-row{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:8px 10px;border-radius:10px;background:color-mix(in srgb,currentColor 4%,transparent);min-width:0}
.rok-host-account-info{display:grid;gap:2px;min-width:0;flex:1}
.rok-host-account-info strong{font-size:13px;font-weight:550;overflow-wrap:anywhere}
.rok-host-account-info span{font-size:11px;opacity:.65;overflow-wrap:anywhere}
.rok-host-account-actions{display:inline-flex;align-items:center;gap:6px;flex-shrink:0}
.rok-host-btn{border:1px solid color-mix(in srgb,currentColor 20%,transparent);border-radius:8px;padding:4px 10px;background:transparent;color:inherit;cursor:pointer;font-size:12px}
.rok-host-btn:disabled{opacity:.45;cursor:not-allowed}
.rok-host-mode-toggle{display:grid;grid-template-columns:1fr 1fr;gap:6px;padding:4px;border-radius:10px;border:1px solid color-mix(in srgb,currentColor 12%,transparent);background:color-mix(in srgb,currentColor 3%,transparent)}
.rok-host-mode-btn{border:0;border-radius:7px;padding:7px 10px;background:transparent;color:inherit;font-size:12px;font-weight:500;cursor:pointer;opacity:.72}
.rok-host-mode-btn[aria-pressed=true]{background:color-mix(in srgb,currentColor 12%,transparent);opacity:1;font-weight:600}
@media(max-width:480px){.rok-host-dialog .rok-host-content{padding:26px 24px}.rok-host-dialog .sand-dialog__title{font-size:22px}}
`;
const rokBlockComposedEnter = composing => event => {
  if (event.key === 'Enter' && (event.nativeEvent.isComposing || event.keyCode === 229)) event.preventDefault();
};
function RokHostConnection() {
  const [open, setOpen] = Q.useState(false), [server, setServer] = Q.useState(''), [key, setKey] = Q.useState('');
  const [username, setUsername] = Q.useState(''), [password, setPassword] = Q.useState('');
  const [authMode, setAuthMode] = Q.useState('password');
  const [editing, setEditing] = Q.useState(false), [addingAccount, setAddingAccount] = Q.useState(false), [tailcat, setTailcat] = Q.useState(false);
  const [changingPassword, setChangingPassword] = Q.useState(false);
  const [currentPassword, setCurrentPassword] = Q.useState(''), [newPassword, setNewPassword] = Q.useState(''), [confirmPassword, setConfirmPassword] = Q.useState('');
  const [notice, setNotice] = Q.useState('');
  const [localRole, setLocalRole] = Q.useState(null);
  const [accounts, setAccounts] = Q.useState([]);
  const [busy, setBusy] = Q.useState(false), [error, setError] = Q.useState(''), [status, setStatus] = Q.useState(null);
  const input = Q.useRef(null), submitting = Q.useRef(false), composing = Q.useRef(false), editingRef = Q.useRef(false), addingRef = Q.useRef(false);
  editingRef.current = editing;
  addingRef.current = addingAccount;
  const applyStatus = value => {
    setStatus(value);
    if (value?.role) setLocalRole(value.role);
    if (!editingRef.current && !addingRef.current && !submitting.current) { setTailcat(value.tailcat === true); if (value.server) setServer(value.server); }
  };
  const refresh = () => {
    const reqs = [window.localBot.connectionStatus().then(applyStatus).catch(failure => setError(failure?.message || rokText('无法读取连接状态。', 'Could not load connection status.')))];
    if (typeof window.localBot.getLocalStatus === 'function') {
      reqs.push(window.localBot.getLocalStatus().then(res => { if (res?.role) setLocalRole(res.role); }).catch(() => {}));
    }
    if (typeof window.localBot.listAccounts === 'function') {
      reqs.push(window.localBot.listAccounts().then(res => { if (Array.isArray(res?.accounts)) setAccounts(res.accounts); }).catch(() => {}));
    }
    return Promise.all(reqs);
  };
  const request = () => {
    window.__rokLocalConnectionRequested = false; window.__grokLocalConnectionRequested = false;
    setError(''); setNotice(''); setKey(''); setUsername(''); setPassword('');
    setAuthMode('password'); setEditing(false); setAddingAccount(false); setChangingPassword(false);
    setCurrentPassword(''); setNewPassword(''); setConfirmPassword('');
    setOpen(true); void refresh();
  };
  Q.useEffect(() => {
    void refresh();
    return window.localBot.onConnectionChanged(applyStatus);
  }, []);
  Q.useEffect(() => {
    if (!open) return;
    const timer = setInterval(refresh, 5000);
    return () => clearInterval(timer);
  }, [open]);
  Q.useEffect(() => {
    // Opening both parent settings and the nested dialog in the same commit
    // makes the parent's focus manager hide the new dialog from accessibility.
    const pending = (window.__rokLocalConnectionRequested || window.__grokLocalConnectionRequested) ? setTimeout(request, 0) : null;
    window.addEventListener('rokbot-local:connect-request', request);
    window.addEventListener('grokbot-local:connect-request', request);
    return () => {
      clearTimeout(pending);
      window.removeEventListener('rokbot-local:connect-request', request);
      window.removeEventListener('grokbot-local:connect-request', request);
    };
  }, []);
  const connect = async event => {
    event.preventDefault();
    if (submitting.current || !server.trim()) return;
    if (!editing && (authMode === 'password' ? !password : !key.trim())) return;
    submitting.current = true; setBusy(true); setError('');
    try {
      const result = await window.localBot.pair({
        server, mode: authMode, username, password, key, tailcat, edit: editing, keepPrevious: addingAccount,
      });
      if (!result?.ok) throw new Error(result?.error || rokText('连接失败，请检查登录信息后重试。', 'Could not connect. Check your credentials and try again.'));
      setKey(''); setUsername(''); setPassword(''); setEditing(false); setAddingAccount(false); setOpen(false);
    }
    catch (failure) { setError(failure?.message || rokText('操作失败，请重试。', 'Something went wrong. Try again.')); }
    finally { submitting.current = false; setBusy(false); }
  };
  const disconnect = async () => {
    if (submitting.current) return;
    submitting.current = true; setBusy(true); setError(''); setNotice('');
    try { await window.localBot.disconnect(); setStatus({ paired: false }); setKey(''); setPassword(''); }
    catch (failure) { setError(failure?.message || rokText('操作失败，请重试。', 'Something went wrong. Try again.')); }
    finally { submitting.current = false; setBusy(false); }
  };
  const submitPasswordChange = async event => {
    event.preventDefault();
    if (submitting.current || !currentPassword || !newPassword) return;
    if (newPassword !== confirmPassword) { setError(rokText('两次输入的新密码不一致。', 'New passwords do not match.')); return; }
    submitting.current = true; setBusy(true); setError(''); setNotice('');
    try {
      await window.localBot.changePassword({ currentPassword, newPassword });
      setCurrentPassword(''); setNewPassword(''); setConfirmPassword('');
      setChangingPassword(false);
      setNotice(rokText('密码已更新，下次登录请使用新密码。', 'Password updated. Use your new password next time you sign in.'));
    } catch (failure) {
      setError(failure?.message || rokText('修改密码失败，请重试。', 'Could not update password. Try again.'));
    } finally {
      submitting.current = false; setBusy(false);
    }
  };
  Q.useEffect(() => { if (open && status && (!status.paired || addingAccount)) input.current?.focus(); }, [open, status?.paired, addingAccount]);
  const retainFocus = event => {
    if (event.key !== 'Tab') return;
    const fields = [...event.currentTarget.querySelectorAll('button:not([disabled]), input:not([disabled]), select:not([disabled])')].filter(element => element.tabIndex >= 0 && element.getClientRects().length);
    if (!fields.length) return;
    event.preventDefault(); event.stopPropagation();
    const current = fields.indexOf(document.activeElement);
    fields[(current + (event.shiftKey ? -1 : 1) + fields.length) % fields.length].focus();
  };
  const field = (label, value, onChange, type, placeholder, ref, options = {}) => l.jsxs('label', { children: [label,
    l.jsx('input', { className: rokInputClass, 'aria-label': label, type, value, placeholder, ref,
      required: options.required !== false,
      autoComplete: options.autoComplete ?? 'off', spellCheck: false, disabled: busy,
      maxLength: options.maxLength ?? (options.code ? 6 : undefined),
      pattern: options.code ? '[A-Za-z0-9]{6}' : undefined,
      autoCapitalize: options.code ? 'characters' : 'off',
      onChange: event => onChange(event.currentTarget.value),
      onCompositionStart: () => { composing.current = true; }, onCompositionEnd: () => { composing.current = false; },
      onKeyDown: rokBlockComposedEnter(composing) })] });
  const paired = Boolean(status?.paired), person = status?.profile;
  const activeAccount = accounts.find(acc => acc.active) ?? null;
  const effectiveRole = localRole ?? activeAccount?.user?.role ?? status?.role ?? 'admin';
  const accountDisplayName = activeAccount?.user?.displayName || person?.displayName || activeAccount?.user?.username || rokText('本地账户', 'Local account');
  const accountUsername = activeAccount?.user?.username || status?.username || status?.user?.username || '';
  const hasAccountsApi = typeof window.localBot?.listAccounts === 'function';
  const title = paired ? rokText('账户与连接', 'Account & connection') : rokText('连接你的 RokBot', 'Connect your RokBot');
  const stateLabel = status?.state === 'online' ? rokText('已连接', 'Connected') : status?.state === 'connecting' ? rokText('正在连接', 'Connecting') : rokText('正在重新连接', 'Reconnecting');
  const formInvalid = !server.trim() || (!editing && (authMode === 'password' ? !password : !key.trim()));
  return l.jsxs(l.Fragment, { children: [
    l.jsx(me, { onClick: request, size: 'md', style: ze.actionWeakBorder, variant: 'secondary', children: rokText('账户与连接', 'Account & connection') }),
    open ? l.jsxs(RokDialogParts.Root, { 'aria-label': title, open: true, onOpenChange: setOpen,
      variant: 'rich', className: 'rok-host-dialog', initialFocus: input, onKeyDown: retainFocus, children: [
      l.jsx('style', { children: rokConnectionStyles }), l.jsx(RokDialogParts.CloseButton, {}),
      !status ? l.jsx('div', { className: 'rok-host-content', role: 'status', children: error || rokText('正在读取连接…', 'Loading connection…') }) : paired && changingPassword ?
      l.jsxs('form', { className: 'rok-host-content', onSubmit: submitPasswordChange, children: [
        l.jsx('header', { children: l.jsx(RokDialogParts.Title, { children: rokText('修改密码', 'Change password') }) }),
        l.jsxs('div', { className: 'rok-host-fields', children: [
          l.jsxs('label', { children: [rokText('当前密码', 'Current password'), l.jsx('input', { className: rokInputClass, type: 'password', value: currentPassword, maxLength: 128, required: true, disabled: busy, autoComplete: 'current-password', onChange: event => setCurrentPassword(event.currentTarget.value), onCompositionStart: () => { composing.current = true; }, onCompositionEnd: () => { composing.current = false; }, onKeyDown: rokBlockComposedEnter(composing) })] }),
          l.jsxs('label', { children: [rokText('新密码', 'New password'), l.jsx('input', { className: rokInputClass, type: 'password', value: newPassword, minLength: 8, maxLength: 128, required: true, disabled: busy, autoComplete: 'new-password', placeholder: rokText('至少 8 位', 'At least 8 characters'), onChange: event => setNewPassword(event.currentTarget.value), onCompositionStart: () => { composing.current = true; }, onCompositionEnd: () => { composing.current = false; }, onKeyDown: rokBlockComposedEnter(composing) })] }),
          l.jsxs('label', { children: [rokText('确认新密码', 'Confirm new password'), l.jsx('input', { className: rokInputClass, type: 'password', value: confirmPassword, minLength: 8, maxLength: 128, required: true, disabled: busy, autoComplete: 'new-password', onChange: event => setConfirmPassword(event.currentTarget.value), onCompositionStart: () => { composing.current = true; }, onCompositionEnd: () => { composing.current = false; }, onKeyDown: rokBlockComposedEnter(composing) })] }),
          error ? l.jsx('p', { className: 'rok-host-error', role: 'alert', children: error }) : null] }),
        l.jsxs('div', { className: 'rok-host-actions', children: [
          l.jsx(RokDialogParts.Action, { type: 'button', onClick: () => { setChangingPassword(false); setError(''); }, disabled: busy, variant: 'secondary', children: rokText('取消', 'Cancel') }),
          l.jsx(RokDialogParts.Action, { type: 'submit', disabled: busy || !currentPassword || newPassword.length < 8 || !confirmPassword, pending: busy, variant: 'primary', children: busy ? rokText('正在保存…', 'Saving…') : rokText('保存密码', 'Save password') })] })] }) : paired && !editing && !addingAccount ?
      l.jsxs('section', { className: 'rok-host-content', children: [
        l.jsxs('header', { children: [l.jsx(RokDialogParts.Title, { children: title }),
          null] }),
        l.jsxs('div', { className: 'rok-host-summary-card', children: [
          l.jsxs('div', { className: 'rok-host-identity', children: [
            person?.avatarDataUrl ? l.jsx('img', { className: 'rok-host-avatar', src: person.avatarDataUrl, alt: '' }) :
              l.jsx('span', { className: 'rok-host-avatar rok-host-avatar-fallback', 'aria-hidden': true, children: Array.from(accountDisplayName || 'R')[0] }),
            l.jsxs('div', { className: 'rok-host-person', children: [
              l.jsx('strong', { children: accountDisplayName }),
              l.jsxs('div', { className: 'rok-host-person-meta', children: [
                accountUsername ? l.jsx('span', { children: `@${accountUsername}` }) : null,
                l.jsx('span', { className: 'rok-account-pill', 'data-role': effectiveRole === 'member' ? 'member' : 'admin', children: effectiveRole === 'member' ? rokText('普通用户', 'Member') : rokText('管理员', 'Admin') }),
              ] })] })] }),
          l.jsxs('div', { className: 'rok-host-details', style: { padding: 0, border: 0, background: 'transparent' }, children: [
            l.jsxs('div', { className: 'rok-host-detail', children: [l.jsx('span', { children: 'Host' }), l.jsx('span', { children: person?.hostName || 'RokBot Host' })] }),
            l.jsxs('div', { className: 'rok-host-detail', children: [l.jsx('span', { children: rokText('连接状态', 'Status') }),
              l.jsx('span', { className: 'rok-host-status', 'data-online': status.state === 'online', role: 'status', children: stateLabel })] }),
            l.jsxs('div', { className: 'rok-host-detail', children: [l.jsx('span', { children: rokText('连接方式', 'Connection') }),
              l.jsx('span', { children: status.tailcat ? 'Tailcat' + (status.transportPath === 'relay' ? ' · ' + rokText('中继', 'Relay') : status.transportPath === 'direct' ? ' · ' + rokText('直连', 'Direct') : '') : rokText('直接连接', 'Direct') })] }),
            l.jsxs('div', { className: 'rok-host-detail', children: [l.jsx('span', { children: rokText('配置权限', 'Config scope') }),
              l.jsx('span', { 'data-role': effectiveRole === 'member' ? 'member' : 'admin', children: effectiveRole === 'member'
                ? rokText('普通用户 · 只读继承 Host 配置', 'Member · Inherited Host config (read-only)')
                : rokText('管理员 · 可编辑全部配置', 'Admin · Full configuration access') })] })] }),
        ] }),
        hasAccountsApi ? l.jsxs('div', { className: 'rok-host-details', children: [
          l.jsxs('div', { className: 'rok-host-accounts-head', children: [
            l.jsx('span', { children: rokText('多账号管理', 'Accounts') }),
            l.jsx('button', { type: 'button', className: 'rok-host-btn', disabled: busy, onClick: () => {
              setError(''); setNotice(''); setUsername(''); setPassword(''); setKey('');
              setAuthMode('password'); setEditing(false);
              if (status?.server) setServer(status.server);
              setTailcat(status?.tailcat === true);
              setAddingAccount(true);
            }, children: rokText('登录其他账号', 'Sign in another account') }),
          ] }),
          ...accounts.map(acc => {
            const label = acc.user?.displayName || acc.user?.username || acc.deviceId;
            const roleText = acc.user?.role === 'member' ? rokText('普通用户', 'Member') : acc.user?.role === 'admin' ? rokText('管理员', 'Admin') : '';
            const meta = [acc.user?.username ? `@${acc.user.username}` : '', acc.server || '', roleText].filter(Boolean).join(' · ');
            return l.jsxs('div', { className: 'rok-host-account-row', children: [
              l.jsxs('div', { className: 'rok-host-account-info', children: [
                l.jsx('strong', { children: label }),
                meta ? l.jsx('span', { children: meta }) : null,
              ] }),
              l.jsx('div', { className: 'rok-host-account-actions', children: acc.active
                ? l.jsx('span', { className: 'rok-account-pill', children: rokText('当前', 'Active') })
                : l.jsxs(l.Fragment, { children: [
                    l.jsx('button', { type: 'button', className: 'rok-host-btn', disabled: busy, onClick: async () => {
                      setBusy(true); setError('');
                      try {
                        const res = await window.localBot.switchAccount(acc.id);
                        if (!res?.ok) throw new Error(res?.error || rokText('切换账号失败', 'Could not switch account'));
                        setOpen(false);
                      } catch (failure) { setError(failure?.message || rokText('切换账号失败', 'Could not switch account')); }
                      finally { setBusy(false); }
                    }, children: rokText('切换', 'Switch') }),
                    typeof window.localBot?.removeAccount === 'function' ? l.jsx('button', { type: 'button', className: 'rok-host-btn', disabled: busy, onClick: async () => {
                      setBusy(true); setError('');
                      try {
                        const res = await window.localBot.removeAccount(acc.id);
                        if (res?.ok === false) throw new Error(res?.error || rokText('移除账号失败', 'Could not remove account'));
                        await refresh();
                      } catch (failure) { setError(failure?.message || rokText('移除账号失败', 'Could not remove account')); }
                      finally { setBusy(false); }
                    }, children: rokText('移除', 'Remove') }) : null,
                  ] }) }),
            ] }, acc.id);
          }),
        ] }) : null,
        notice ? l.jsx('p', { role: 'status', style: { color: '#62ad87', margin: 0, fontSize: 13 }, children: notice }) : null,
        error ? l.jsx('p', { className: 'rok-host-error', role: 'alert', children: error }) : null,
        l.jsxs('div', { className: 'rok-host-actions rok-host-paired-actions', children: [
          l.jsx(RokDialogParts.Action, { type: 'button', onClick: disconnect, disabled: busy, pending: busy, variant: 'secondary', children: busy ? rokText('正在退出…', 'Disconnecting…') : rokText('退出连接', 'Disconnect') }),
          typeof window.localBot?.changePassword === 'function' ? l.jsx(RokDialogParts.Action, { type: 'button', onClick: () => { setError(''); setNotice(''); setChangingPassword(true); }, variant: 'secondary', children: rokText('修改密码', 'Change password') }) : null,
          l.jsx(RokDialogParts.Action, { type: 'button', onClick: () => { setError(''); setNotice(''); setEditing(true); }, variant: 'secondary', children: rokText('编辑连接', 'Edit connection') }),
          l.jsx(RokDialogParts.Action, { type: 'button', onClick: () => setOpen(false), variant: 'primary', children: rokText('完成', 'Done') })] })] }) :
      l.jsxs('form', { className: 'rok-host-content', onSubmit: connect, children: [
        l.jsxs('header', { children: [
          l.jsxs('div', { className: 'rok-host-brand', children: [
            l.jsx('img', { src: new URL('../../../local-client/icon.png', import.meta.url).href, alt: 'RokBot' })] }),
          l.jsx(RokDialogParts.Title, { children: editing ? rokText('编辑连接', 'Edit connection') : addingAccount ? rokText('登录其他账号', 'Sign in another account') : rokText('连接你的 RokBot', 'Connect your RokBot') }),
          null] }),
        l.jsxs('div', { className: 'rok-host-fields', children: [
          l.jsxs('div', { className: 'rok-host-detail', children: [l.jsx('span', { children: 'Tailcat' }), l.jsx(Re, { isChecked: tailcat, isDisabled: busy, label: 'Tailcat', onToggle: () => setTailcat(!tailcat), size: 'md' })] }),
          field(tailcat ? rokText('连接链接', 'Connection link') : rokText('Host 地址', 'Host address'), server, setServer, 'url', tailcat ? 'tailcat://connect/…' : 'https://bot.example.com', input),
          !editing ? l.jsxs(l.Fragment, { children: [
            l.jsxs('div', { className: 'rok-host-mode-toggle', role: 'group', 'aria-label': rokText('登录方式', 'Sign-in method'), children: [
              l.jsx('button', { type: 'button', className: 'rok-host-mode-btn', 'aria-pressed': authMode === 'password', disabled: busy, onClick: () => { setAuthMode('password'); setError(''); }, children: rokText('账号密码登录', 'Account & password') }),
              l.jsx('button', { type: 'button', className: 'rok-host-mode-btn', 'aria-pressed': authMode === 'code', disabled: busy, onClick: () => { setAuthMode('code'); setError(''); }, children: rokText('配对码登录', 'Pairing code') }),
            ] }),
            authMode === 'password' ? l.jsxs(l.Fragment, { children: [
              field(rokText('用户名', 'Username'), username, setUsername, 'text', rokText('普通用户必填，主管理员可留空', 'Username (optional for primary admin)'), null, { required: false, maxLength: 64, autoComplete: 'username' }),
              field(rokText('密码', 'Password'), password, setPassword, 'password', rokText('输入账号密码', 'Password'), null, { maxLength: 128, autoComplete: 'current-password' }),
            ] }) : field(rokText('配对码', 'Pairing code'), key, value => setKey(value.toUpperCase()), 'text', rokText('输入新的配对码', 'Pairing code'), null, { code: true }),
          ] }) : null,
          error ? l.jsx('p', { className: 'rok-host-error', role: 'alert', children: error }) : null] }),
        l.jsxs('div', { className: 'rok-host-actions', children: [
          l.jsx(RokDialogParts.Action, { type: 'button', onClick: () => {
            if (addingAccount) { setAddingAccount(false); setError(''); setPassword(''); setKey(''); }
            else if (editing) { setEditing(false); setError(''); }
            else setOpen(false);
          }, variant: 'secondary', children: addingAccount ? rokText('返回', 'Back') : rokText('取消', 'Cancel') }),
          l.jsx(RokDialogParts.Action, { type: 'submit', disabled: busy || formInvalid, pending: busy,
            variant: 'primary', children: busy ? rokText('正在连接…', 'Connecting…') : editing ? rokText('保存', 'Save') : addingAccount ? rokText('登录并添加', 'Sign in & add') : rokText('连接', 'Connect') })] })] })] }) : null,
  ] });
}
