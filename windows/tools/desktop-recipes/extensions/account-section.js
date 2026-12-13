
// Appended to the original 1.11.1 Account settings section; $, Q, l, RokAccountToggle and f
// are its JSX runtime, React, Button, Toggle and Dialog parts.
const grokAccountInputClass = 'sand-9f619 sand-h8yej3 sand-dj266r sand-14z9mp sand-at24cr sand-1lziwak sand-1yrsyyn sand-2vl965 sand-10b6aqq sand-e2zdcy sand-mkeg23 sand-1y0btm7 sand-17tbahu sand-vk9egn sand-ur7f20 sand-10e981r sand-tyxrsu sand-jb2p0i sand-fc7y3v sand-1yxxptd sand-1t137rt sand-1h7ufjq';
const grokAccountStyles = `
.grok-host-dialog{width:min(440px,calc(100vw - 32px))!important;max-width:calc(100vw - 32px)!important;height:auto!important;max-height:calc(100vh - 32px);overflow:auto}
.grok-host-dialog .grok-host-content{padding:30px;min-width:0;display:grid;gap:24px}
.grok-host-dialog header{display:grid;gap:10px;text-align:left}
.grok-host-dialog .grok-host-brand{display:flex;align-items:center;justify-content:space-between;margin-bottom:6px}
.grok-host-dialog .grok-host-brand img{display:block;width:44px;height:44px}
.grok-host-dialog .sand-dialog__title{font-size:24px;line-height:1.25;letter-spacing:-.45px;text-align:left}
.grok-host-identity{display:flex;align-items:center;gap:16px;min-width:0;padding:2px 0 4px}
.grok-host-avatar{width:64px;height:64px;border-radius:50%;flex:0 0 64px;object-fit:cover;background:color-mix(in srgb,currentColor 7%,transparent)}
.grok-host-avatar-fallback{display:grid;place-items:center;font-size:25px;font-weight:500}
.grok-host-person{min-width:0;display:grid;gap:7px}
.grok-host-person strong{font-size:21px;line-height:1.25;letter-spacing:-.4px;font-weight:550;overflow-wrap:anywhere}
.grok-host-person span{font-size:12px;opacity:.5}
.grok-host-details{padding:16px;border:1px solid color-mix(in srgb,currentColor 10%,transparent);background:color-mix(in srgb,currentColor 3%,transparent);border-radius:14px;display:grid;gap:14px;min-width:0}
.grok-host-detail{display:flex;align-items:baseline;justify-content:space-between;gap:18px;min-width:0;font-size:13px;line-height:1.5}
.grok-host-detail>span:first-child{opacity:.55;flex-shrink:0}
.grok-host-detail>span:last-child{text-align:right;overflow-wrap:anywhere;min-width:0}
.grok-host-status{display:inline-flex;align-items:center;gap:7px}
.grok-host-status:before{content:'';width:6px;height:6px;border-radius:50%;background:#b49a60;flex-shrink:0}
.grok-host-status[data-online=true]:before{background:#62ad87}
.grok-host-paired-actions{justify-content:space-between!important;margin-top:2px!important}
.grok-host-fields{display:grid;gap:20px;min-width:0}
.grok-host-fields label{display:grid;gap:8px;font-size:13px;min-width:0}
.grok-host-fields input,.grok-host-fields select{min-width:0;width:100%;height:44px;padding:10px 12px;font-size:14px}
.grok-host-error{color:var(--sand-text-error,#df6464);margin:0;font-size:13px;line-height:1.5;overflow-wrap:anywhere}
.grok-host-success{color:#62ad87;margin:0;font-size:13px;line-height:1.5;overflow-wrap:anywhere}
.grok-host-hint{opacity:.7;margin:0;font-size:12px;line-height:1.5;overflow-wrap:anywhere}
.grok-host-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:0;flex-wrap:wrap}
.grok-account-summary{display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap}
.grok-account-pill{display:inline-flex;align-items:center;padding:1px 7px;border-radius:999px;font-size:11px;line-height:1.4;border:1px solid color-mix(in srgb,currentColor 18%,transparent);opacity:.85}
.grok-host-summary-card{padding:16px;border:1px solid color-mix(in srgb,currentColor 10%,transparent);background:color-mix(in srgb,currentColor 3%,transparent);border-radius:14px;display:grid;gap:14px;min-width:0}
.grok-host-person-meta{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:12px;opacity:.75}
.grok-host-accounts-head{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}
.grok-host-accounts-head>span{font-size:13px;font-weight:550;opacity:.85}
.grok-host-account-row{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:8px 10px;border-radius:10px;background:color-mix(in srgb,currentColor 4%,transparent);min-width:0}
.grok-host-account-info{display:grid;gap:2px;min-width:0;flex:1}
.grok-host-account-info strong{font-size:13px;font-weight:550;overflow-wrap:anywhere}
.grok-host-account-info span{font-size:11px;opacity:.65;overflow-wrap:anywhere}
.grok-host-account-actions{display:inline-flex;align-items:center;gap:6px;flex-shrink:0}
.grok-host-mode-toggle{display:grid;grid-template-columns:1fr 1fr;gap:6px;padding:4px;border-radius:10px;border:1px solid color-mix(in srgb,currentColor 12%,transparent);background:color-mix(in srgb,currentColor 3%,transparent)}
.grok-host-mode-btn{border:0;border-radius:7px;padding:7px 10px;background:transparent;color:inherit;font-size:12px;font-weight:500;cursor:pointer;opacity:.72}
.grok-host-mode-btn[aria-pressed=true]{background:color-mix(in srgb,currentColor 12%,transparent);opacity:1;font-weight:600}
.grok-account-name{display:inline-flex;align-items:center;gap:8px;max-width:100%;width:fit-content;border:0;padding:0;background:none;color:inherit;font:inherit;text-align:left;cursor:pointer}
.grok-account-name span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.grok-account-name svg{width:14px;height:14px;flex:none;opacity:0;transition:opacity .12s}
.grok-account-name:hover svg,.grok-account-name:focus-visible svg{opacity:.5}
.grok-account-name:focus-visible{outline:2px solid currentColor;outline-offset:4px;border-radius:3px}
@media(prefers-reduced-motion:reduce){.grok-account-name svg{transition:none}}
@media(max-width:480px){.grok-host-dialog .grok-host-content{padding:22px 18px}.grok-host-dialog .sand-dialog__title{font-size:22px}}
`;
const grokAccountBlockComposedEnter = composing => event => {
  if (event.key === 'Enter' && (event.nativeEvent.isComposing || event.keyCode === 229)) event.preventDefault();
};
function GrokAccountHost() {
  const [info, setInfo] = Q.useState({ host: 'RokBot Host', state: 'connecting', role: null, accountCount: 0 });
  Q.useEffect(() => {
    let alive = true;
    const sync = status => {
      if (!alive) return;
      setInfo(prev => ({
        host: status?.profile?.hostName || prev.host || 'RokBot Host',
        state: status?.state || prev.state || 'connecting',
        role: status?.role ?? prev.role,
        accountCount: prev.accountCount,
      }));
      if (typeof window.localBot?.getLocalStatus === 'function') {
        void window.localBot.getLocalStatus().then(res => {
          if (alive && res?.role) setInfo(prev => ({ ...prev, role: res.role }));
        }).catch(() => {});
      }
      if (typeof window.localBot?.listAccounts === 'function') {
        void window.localBot.listAccounts().then(res => {
          if (alive && Array.isArray(res?.accounts)) setInfo(prev => ({ ...prev, accountCount: res.accounts.length }));
        }).catch(() => {});
      }
    };
    void window.localBot.connectionStatus().then(sync).catch(() => {});
    const release = window.localBot.onConnectionChanged(sync);
    return () => { alive = false; release?.(); };
  }, []);
  const stateLabel = info.state === 'online'
    ? grokText('已连接', 'Connected')
    : info.state === 'connecting'
      ? grokText('正在连接', 'Connecting')
      : grokText('正在重新连接', 'Reconnecting');
  const roleLabel = info.role === 'member' ? grokText('普通用户', 'Member') : grokText('管理员', 'Admin');
  return $.jsxs('span', { className: 'grok-account-summary', children: [
    $.jsx('span', { className: 'grok-host-status', 'data-online': info.state === 'online', children: stateLabel }),
    $.jsx('span', { 'aria-hidden': true, children: '·' }),
    $.jsx('span', { children: info.host }),
    info.role ? $.jsx('span', { className: 'grok-account-pill', 'data-role': info.role === 'member' ? 'member' : 'admin', children: roleLabel }) : null,
    info.accountCount > 1 ? $.jsx('span', { className: 'grok-account-pill', children: grokText(`${info.accountCount} 个账号`, `${info.accountCount} accounts`) }) : null,
  ] });
}
function GrokAccountName({ className, name, onCommit }) {
  const [open, setOpen] = Q.useState(false), [value, setValue] = Q.useState(name);
  const [busy, setBusy] = Q.useState(false), [error, setError] = Q.useState('');
  const input = Q.useRef(null), composing = Q.useRef(false), submitting = Q.useRef(false);
  const edit = () => { setValue(name); setError(''); setOpen(true); };
  const save = async event => {
    event.preventDefault();
    if (submitting.current || !value.trim()) return;
    submitting.current = true; setBusy(true); setError('');
    try { await onCommit(value.trim()); setOpen(false); }
    catch (failure) { setError(failure.message || grokText('保存失败，请重试。', 'Could not save. Try again.')); }
    finally { submitting.current = false; setBusy(false); }
  };
  return $.jsxs($.Fragment, { children: [
    $.jsx('style', { children: grokAccountStyles }),
    $.jsxs('button', { type: 'button', className: `grok-account-name ${className}`, onClick: edit,
      'aria-label': grokText('修改账户名称', 'Edit account name'), children: [$.jsx('span', { children: name }),
        $.jsx('svg', { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, 'aria-hidden': true,
          children: $.jsx('path', { d: 'm16 3 5 5L8 21H3v-5L16 3Zm-2 2 5 5' }) })] }),
    open ? $.jsxs(f.Root, { open: true, onOpenChange: setOpen, size: 'sm',
      className: 'grok-host-dialog', 'aria-label': grokText('修改账户名称', 'Edit account name'), initialFocus: input, children: [
      $.jsx(f.CloseButton, {}),
      $.jsxs('form', { className: 'grok-host-content', onSubmit: save, children: [
        $.jsx('header', { children: $.jsx(f.Title, { children: grokText('修改账户名称', 'Edit account name') }) }),
        $.jsx('div', { className: 'grok-host-fields', children:
          $.jsxs('label', { children: [grokText('账户名称', 'Account name'), $.jsx('input', { ref: input, className: grokAccountInputClass,
            value, maxLength: 80, required: true, disabled: busy, 'aria-label': grokText('账户名称', 'Account name'),
            onChange: event => setValue(event.currentTarget.value),
            onCompositionStart: () => { composing.current = true; }, onCompositionEnd: () => { composing.current = false; },
            onKeyDown: grokAccountBlockComposedEnter(composing) })] }) }),
        error ? $.jsx('p', { className: 'grok-host-error', role: 'alert', children: error }) : null,
        $.jsxs('div', { className: 'grok-host-actions', children: [
          $.jsx(f.Action, { type: 'button', variant: 'secondary', onClick: () => setOpen(false), disabled: busy, children: grokText('取消', 'Cancel') }),
          $.jsx(f.Action, { type: 'submit', variant: 'primary', disabled: busy || !value.trim(), pending: busy, children: grokText('保存', 'Save') })] })] })] }) : null,
  ] });
}
function GrokHostConnection() {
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
    const reqs = [window.localBot.connectionStatus().then(applyStatus).catch(failure => setError(failure?.message || grokText('无法读取连接状态。', 'Could not load connection status.')))];
    if (typeof window.localBot.getLocalStatus === 'function') {
      reqs.push(window.localBot.getLocalStatus().then(res => { if (res?.role) setLocalRole(res.role); }).catch(() => {}));
    }
    if (typeof window.localBot.listAccounts === 'function') {
      reqs.push(window.localBot.listAccounts().then(res => { if (Array.isArray(res?.accounts)) setAccounts(res.accounts); }).catch(() => {}));
    }
    return Promise.all(reqs);
  };
  const request = () => {
    window.__grokLocalConnectionRequested = false;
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
    const pending = window.__grokLocalConnectionRequested ? setTimeout(request, 0) : null;
    window.addEventListener('grokbot-local:connect-request', request);
    return () => { clearTimeout(pending); window.removeEventListener('grokbot-local:connect-request', request); };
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
      if (!result?.ok) throw new Error(result?.error || grokText('连接失败，请检查登录信息后重试。', 'Could not connect. Check your credentials and try again.'));
      setKey(''); setUsername(''); setPassword(''); setEditing(false); setAddingAccount(false); setOpen(false);
    }
    catch (failure) { setError(failure?.message || grokText('操作失败，请重试。', 'Something went wrong. Try again.')); }
    finally { submitting.current = false; setBusy(false); }
  };
  const disconnect = async () => {
    if (submitting.current) return;
    submitting.current = true; setBusy(true); setError(''); setNotice('');
    try { await window.localBot.disconnect(); setStatus({ paired: false }); setKey(''); setPassword(''); }
    catch (failure) { setError(failure?.message || grokText('操作失败，请重试。', 'Something went wrong. Try again.')); }
    finally { submitting.current = false; setBusy(false); }
  };
  const submitPasswordChange = async event => {
    event.preventDefault();
    if (submitting.current || !currentPassword || !newPassword) return;
    if (newPassword !== confirmPassword) { setError(grokText('两次输入的新密码不一致。', 'New passwords do not match.')); return; }
    submitting.current = true; setBusy(true); setError(''); setNotice('');
    try {
      await window.localBot.changePassword({ currentPassword, newPassword });
      setCurrentPassword(''); setNewPassword(''); setConfirmPassword('');
      setChangingPassword(false);
      setNotice(grokText('密码已更新，下次登录请使用新密码。', 'Password updated. Use your new password next time you sign in.'));
    } catch (failure) {
      setError(failure?.message || grokText('修改密码失败，请重试。', 'Could not update password. Try again.'));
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
  const field = (label, value, onChange, type, placeholder, ref, options = {}) => $.jsxs('label', { children: [label,
    $.jsx('input', { className: grokAccountInputClass, 'aria-label': label, type, value, placeholder, ref,
      required: options.required !== false,
      autoComplete: options.autoComplete ?? 'off', spellCheck: false, disabled: busy,
      maxLength: options.maxLength ?? (options.code ? 6 : undefined),
      pattern: options.code ? '[A-Za-z0-9]{6}' : undefined,
      autoCapitalize: options.code ? 'characters' : 'off',
      onChange: event => onChange(event.currentTarget.value),
      onCompositionStart: () => { composing.current = true; }, onCompositionEnd: () => { composing.current = false; },
      onKeyDown: grokAccountBlockComposedEnter(composing) })] });
  const paired = Boolean(status?.paired), person = status?.profile;
  const activeAccount = accounts.find(acc => acc.active) ?? null;
  const effectiveRole = localRole ?? activeAccount?.user?.role ?? status?.role ?? 'admin';
  const accountDisplayName = activeAccount?.user?.displayName || person?.displayName || activeAccount?.user?.username || grokText('本地账户', 'Local account');
  const accountUsername = activeAccount?.user?.username || status?.username || status?.user?.username || '';
  const hasAccountsApi = typeof window.localBot?.listAccounts === 'function';
  const title = paired ? grokText('账户与连接', 'Account & connection') : grokText('连接你的 RokBot', 'Connect your RokBot');
  const stateLabel = status?.state === 'online' ? grokText('已连接', 'Connected') : status?.state === 'connecting' ? grokText('正在连接', 'Connecting') : grokText('正在重新连接', 'Reconnecting');
  const formInvalid = !server.trim() || (!editing && (authMode === 'password' ? !password : !key.trim()));
  return $.jsxs($.Fragment, { children: [
    $.jsx(l, { onClick: request, size: 'md', variant: 'secondary', children: grokText('账户与连接', 'Account & connection') }),
    open ? $.jsxs(f.Root, { 'aria-label': title, open: true, onOpenChange: setOpen, size: 'sm',
      className: 'grok-host-dialog', initialFocus: input, onKeyDown: retainFocus, children: [
      $.jsx('style', { children: grokAccountStyles }), $.jsx(f.CloseButton, {}),
      !status ? $.jsx('div', { className: 'grok-host-content', role: 'status', children: error || grokText('正在读取连接…', 'Loading connection…') }) : paired && changingPassword ?
      $.jsxs('form', { className: 'grok-host-content', onSubmit: submitPasswordChange, children: [
        $.jsx('header', { children: $.jsx(f.Title, { children: grokText('修改密码', 'Change password') }) }),
        $.jsxs('div', { className: 'grok-host-fields', children: [
          $.jsxs('label', { children: [grokText('当前密码', 'Current password'), $.jsx('input', { className: grokAccountInputClass, type: 'password', value: currentPassword, maxLength: 128, required: true, disabled: busy, autoComplete: 'current-password', onChange: event => setCurrentPassword(event.currentTarget.value), onCompositionStart: () => { composing.current = true; }, onCompositionEnd: () => { composing.current = false; }, onKeyDown: grokAccountBlockComposedEnter(composing) })] }),
          $.jsxs('label', { children: [grokText('新密码', 'New password'), $.jsx('input', { className: grokAccountInputClass, type: 'password', value: newPassword, minLength: 8, maxLength: 128, required: true, disabled: busy, autoComplete: 'new-password', placeholder: grokText('至少 8 位', 'At least 8 characters'), onChange: event => setNewPassword(event.currentTarget.value), onCompositionStart: () => { composing.current = true; }, onCompositionEnd: () => { composing.current = false; }, onKeyDown: grokAccountBlockComposedEnter(composing) })] }),
          $.jsxs('label', { children: [grokText('确认新密码', 'Confirm new password'), $.jsx('input', { className: grokAccountInputClass, type: 'password', value: confirmPassword, minLength: 8, maxLength: 128, required: true, disabled: busy, autoComplete: 'new-password', onChange: event => setConfirmPassword(event.currentTarget.value), onCompositionStart: () => { composing.current = true; }, onCompositionEnd: () => { composing.current = false; }, onKeyDown: grokAccountBlockComposedEnter(composing) })] }),
          error ? $.jsx('p', { className: 'grok-host-error', role: 'alert', children: error }) : null] }),
        $.jsxs('div', { className: 'grok-host-actions', children: [
          $.jsx(f.Action, { type: 'button', onClick: () => { setChangingPassword(false); setError(''); }, disabled: busy, variant: 'secondary', children: grokText('取消', 'Cancel') }),
          $.jsx(f.Action, { type: 'submit', disabled: busy || !currentPassword || newPassword.length < 8 || !confirmPassword, pending: busy, variant: 'primary', children: busy ? grokText('正在保存…', 'Saving…') : grokText('保存密码', 'Save password') })] })] }) : paired && !editing && !addingAccount ?
      $.jsxs('section', { className: 'grok-host-content', children: [
        $.jsx('header', { children: $.jsx(f.Title, { children: title }) }),
        $.jsxs('div', { className: 'grok-host-summary-card', children: [
          $.jsxs('div', { className: 'grok-host-identity', children: [
            person?.avatarDataUrl ? $.jsx('img', { className: 'grok-host-avatar', src: person.avatarDataUrl, alt: '' }) :
              $.jsx('span', { className: 'grok-host-avatar grok-host-avatar-fallback', 'aria-hidden': true, children: Array.from(accountDisplayName || 'R')[0] }),
            $.jsxs('div', { className: 'grok-host-person', children: [
              $.jsx('strong', { children: accountDisplayName }),
              $.jsxs('div', { className: 'grok-host-person-meta', children: [
                accountUsername ? $.jsx('span', { children: `@${accountUsername}` }) : null,
                $.jsx('span', { className: 'grok-account-pill', 'data-role': effectiveRole === 'member' ? 'member' : 'admin', children: effectiveRole === 'member' ? grokText('普通用户', 'Member') : grokText('管理员', 'Admin') }),
              ] })] })] }),
          $.jsxs('div', { className: 'grok-host-details', style: { padding: 0, border: 0, background: 'transparent' }, children: [
            $.jsxs('div', { className: 'grok-host-detail', children: [$.jsx('span', { children: 'Host' }), $.jsx('span', { children: person?.hostName || 'RokBot Host' })] }),
            $.jsxs('div', { className: 'grok-host-detail', children: [$.jsx('span', { children: grokText('连接状态', 'Status') }),
              $.jsx('span', { className: 'grok-host-status', 'data-online': status.state === 'online', role: 'status', children: stateLabel })] }),
            $.jsxs('div', { className: 'grok-host-detail', children: [$.jsx('span', { children: grokText('连接方式', 'Connection') }),
              $.jsx('span', { children: status.tailcat ? 'Tailcat' + (status.transportPath === 'relay' ? ' · ' + grokText('中继', 'Relay') : status.transportPath === 'direct' ? ' · ' + grokText('直连', 'Direct') : '') : grokText('直接连接', 'Direct') })] }),
            $.jsxs('div', { className: 'grok-host-detail', children: [$.jsx('span', { children: grokText('配置权限', 'Config scope') }),
              $.jsx('span', { 'data-role': effectiveRole === 'member' ? 'member' : 'admin', children: effectiveRole === 'member'
                ? grokText('普通用户 · 只读继承 Host 配置', 'Member · Inherited Host config (read-only)')
                : grokText('管理员 · 可编辑全部配置', 'Admin · Full configuration access') })] })] }),
        ] }),
        hasAccountsApi ? $.jsxs('div', { className: 'grok-host-details', children: [
          $.jsxs('div', { className: 'grok-host-accounts-head', children: [
            $.jsx('span', { children: grokText('多账号管理', 'Accounts') }),
            $.jsx(l, { type: 'button', size: 'sm', variant: 'secondary', disabled: busy, onClick: () => {
              setError(''); setNotice(''); setUsername(''); setPassword(''); setKey('');
              setAuthMode('password'); setEditing(false);
              if (status?.server) setServer(status.server);
              setTailcat(status?.tailcat === true);
              setAddingAccount(true);
            }, children: grokText('登录其他账号', 'Sign in another account') }),
          ] }),
          ...accounts.map(acc => {
            const label = acc.user?.displayName || acc.user?.username || acc.deviceId;
            const roleText = acc.user?.role === 'member' ? grokText('普通用户', 'Member') : acc.user?.role === 'admin' ? grokText('管理员', 'Admin') : '';
            const meta = [acc.user?.username ? `@${acc.user.username}` : '', acc.server || '', roleText].filter(Boolean).join(' · ');
            return $.jsxs('div', { className: 'grok-host-account-row', children: [
              $.jsxs('div', { className: 'grok-host-account-info', children: [
                $.jsx('strong', { children: label }),
                meta ? $.jsx('span', { children: meta }) : null,
              ] }),
              $.jsx('div', { className: 'grok-host-account-actions', children: acc.active
                ? $.jsx('span', { className: 'grok-account-pill', children: grokText('当前', 'Active') })
                : $.jsxs($.Fragment, { children: [
                    $.jsx(l, { type: 'button', size: 'sm', variant: 'secondary', disabled: busy, onClick: async () => {
                      setBusy(true); setError('');
                      try {
                        const res = await window.localBot.switchAccount(acc.id);
                        if (!res?.ok) throw new Error(res?.error || grokText('切换账号失败', 'Could not switch account'));
                        setOpen(false);
                      } catch (failure) { setError(failure?.message || grokText('切换账号失败', 'Could not switch account')); }
                      finally { setBusy(false); }
                    }, children: grokText('切换', 'Switch') }),
                    typeof window.localBot?.removeAccount === 'function' ? $.jsx(l, { type: 'button', size: 'sm', variant: 'secondary', sentiment: 'danger', disabled: busy, onClick: async () => {
                      setBusy(true); setError('');
                      try {
                        const res = await window.localBot.removeAccount(acc.id);
                        if (res?.ok === false) throw new Error(res?.error || grokText('移除账号失败', 'Could not remove account'));
                        await refresh();
                      } catch (failure) { setError(failure?.message || grokText('移除账号失败', 'Could not remove account')); }
                      finally { setBusy(false); }
                    }, children: grokText('移除', 'Remove') }) : null,
                  ] }) }),
            ] }, acc.id);
          }),
        ] }) : null,
        notice ? $.jsx('p', { className: 'grok-host-success', role: 'status', children: notice }) : null,
        error ? $.jsx('p', { className: 'grok-host-error', role: 'alert', children: error }) : null,
        $.jsxs('div', { className: 'grok-host-actions grok-host-paired-actions', children: [
          $.jsx(f.Action, { type: 'button', onClick: disconnect, disabled: busy, pending: busy, variant: 'secondary', children: busy ? grokText('正在退出…', 'Disconnecting…') : grokText('退出连接', 'Disconnect') }),
          typeof window.localBot?.changePassword === 'function' ? $.jsx(f.Action, { type: 'button', onClick: () => { setError(''); setNotice(''); setChangingPassword(true); }, variant: 'secondary', children: grokText('修改密码', 'Change password') }) : null,
          $.jsx(f.Action, { type: 'button', onClick: () => { setError(''); setNotice(''); setEditing(true); }, variant: 'secondary', children: grokText('编辑连接', 'Edit connection') }),
          $.jsx(f.Action, { type: 'button', onClick: () => setOpen(false), variant: 'primary', children: grokText('完成', 'Done') })] })] }) :
      $.jsxs('form', { className: 'grok-host-content', onSubmit: connect, children: [
        $.jsxs('header', { children: [
          $.jsx('div', { className: 'grok-host-brand', children: $.jsx('img', {
            src: new URL('../../../local-client/icon.png', import.meta.url).href,
            alt: 'RokBot',
            onError: event => { event.currentTarget.style.display = 'none'; },
          }) }),
          $.jsx(f.Title, { children: editing ? grokText('编辑连接', 'Edit connection') : addingAccount ? grokText('登录其他账号', 'Sign in another account') : grokText('连接你的 RokBot', 'Connect your RokBot') })] }),
        $.jsxs('div', { className: 'grok-host-fields', children: [
          $.jsxs('div', { className: 'grok-host-detail', children: [$.jsx('span', { children: 'Tailcat' }), $.jsx(RokAccountToggle, { isChecked: tailcat, isDisabled: busy, label: 'Tailcat', onToggle: () => setTailcat(!tailcat), size: 'md' })] }),
          field(tailcat ? grokText('连接链接', 'Connection link') : grokText('Host 地址', 'Host address'), server, setServer, 'url', tailcat ? 'tailcat://connect/…' : 'https://bot.example.com', input),
          !editing ? $.jsxs($.Fragment, { children: [
            $.jsxs('div', { className: 'grok-host-mode-toggle', role: 'group', 'aria-label': grokText('登录方式', 'Sign-in method'), children: [
              $.jsx('button', { type: 'button', className: 'grok-host-mode-btn', 'aria-pressed': authMode === 'password', disabled: busy, onClick: () => { setAuthMode('password'); setError(''); }, children: grokText('账号密码登录', 'Account & password') }),
              $.jsx('button', { type: 'button', className: 'grok-host-mode-btn', 'aria-pressed': authMode === 'code', disabled: busy, onClick: () => { setAuthMode('code'); setError(''); }, children: grokText('配对码登录', 'Pairing code') }),
            ] }),
            authMode === 'password' ? $.jsxs($.Fragment, { children: [
              field(grokText('用户名', 'Username'), username, setUsername, 'text', grokText('普通用户必填，主管理员可留空', 'Username (optional for primary admin)'), null, { required: false, maxLength: 64, autoComplete: 'username' }),
              field(grokText('密码', 'Password'), password, setPassword, 'password', grokText('输入账号密码', 'Password'), null, { maxLength: 128, autoComplete: 'current-password' }),
            ] }) : field(grokText('配对码', 'Pairing code'), key, value => setKey(value.toUpperCase()), 'text', grokText('输入新的配对码', 'Pairing code'), null, { code: true }),
          ] }) : null,
          error ? $.jsx('p', { className: 'grok-host-error', role: 'alert', children: error }) : null] }),
        $.jsxs('div', { className: 'grok-host-actions', children: [
          $.jsx(f.Action, { type: 'button', onClick: () => {
            if (addingAccount) { setAddingAccount(false); setError(''); setPassword(''); setKey(''); }
            else if (editing) { setEditing(false); setError(''); }
            else setOpen(false);
          }, variant: 'secondary', children: addingAccount ? grokText('返回', 'Back') : grokText('取消', 'Cancel') }),
          $.jsx(f.Action, { type: 'submit', disabled: busy || formInvalid, pending: busy,
            variant: 'primary', children: busy ? grokText('正在连接…', 'Connecting…') : editing ? grokText('保存', 'Save') : addingAccount ? grokText('登录并添加', 'Sign in & add') : grokText('连接', 'Connect') })] })] })] }) : null,
  ] });
}
