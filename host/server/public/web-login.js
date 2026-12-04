// Sign-in page of the web client (/web/login). A browser signs in with a pairing code from the
// admin page or the administrator password and receives an HttpOnly cookie; the interface itself is
// served only after that. "Open in this browser" on the admin page passes a one-time ticket instead.
import { locale, localize } from './i18n.js';
import english from './locales-en.js';
import { $ } from './ui.js';
import { persistentClientDeviceId } from './ids.js';
import { buildWebPairCredential } from './web-login-input.js';

const LANG_KEY = 'rokbot-login-lang';
const THEME_KEY = 'rokbot-host-theme';

function loadSavedLang() {
  try {
    const saved = localStorage.getItem(LANG_KEY);
    if (saved === 'zh-CN' || saved === 'en') return saved;
  } catch {}
  return locale === 'en' ? 'en' : 'zh-CN';
}

let currentLang = loadSavedLang();
let authMode = 'pairing'; // 'pairing' | 'password'
let sessionState = null;

function tr(source, ...values) {
  if (typeof source !== 'string') return source ?? '';
  const normalized = source.replace(/\s+/g, ' ').trim();
  const translated = currentLang === 'en' ? (english[source] ?? english[normalized] ?? source) : source;
  return translated.replace(/\{(\d+)\}/g, (match, index) => values[index] ?? match);
}

const sayLang = (zhText, enText) => (currentLang === 'en' ? enText : zhText);

localize(document.body);

const form = $('#web-form');
const code = $('#web-code');
const usernameInput = $('#web-username');
const usernameField = $('#web-username-field');
const message = $('#web-message');
const status = $('#web-status');
const modePairingBtn = $('#web-mode-pairing');
const modePasswordBtn = $('#web-mode-password');
const langToggleBtn = $('#web-lang-toggle');
const themeToggleBtn = $('#web-theme-toggle');

const say = text => {
  if (!message) return;
  message.textContent = text;
  message.hidden = !text;
};
const note = text => {
  if (!status) return;
  status.textContent = text;
  status.hidden = !text;
};

const next = () => {
  const params = new URLSearchParams(location.search);
  params.delete('expired');
  const query = params.toString();
  return `/web/${query ? `?${query}` : ''}`;
};

function syncThemeMeta() {
  const theme = document.documentElement.dataset.theme;
  const isDark = theme === 'dark' || (theme !== 'light' && matchMedia('(prefers-color-scheme: dark)').matches);
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', isDark ? '#141414' : '#fcfcfc');
  if (themeToggleBtn) {
    themeToggleBtn.setAttribute('aria-label', isDark
      ? sayLang('切换到浅色主题', 'Switch to light theme')
      : sayLang('切换到深色主题', 'Switch to dark theme'));
  }
}

function tidyPairingInput(raw) {
  return String(raw ?? '').normalize('NFKC').replace(/[\s-]+/g, '').toUpperCase();
}

function applyMode(nextMode, { focusCode = false } = {}) {
  authMode = nextMode === 'password' ? 'password' : 'pairing';
  const isPassword = authMode === 'password';
  if (modePairingBtn) {
    modePairingBtn.classList.toggle('is-active', !isPassword);
    modePairingBtn.setAttribute('aria-selected', String(!isPassword));
  }
  if (modePasswordBtn) {
    modePasswordBtn.classList.toggle('is-active', isPassword);
    modePasswordBtn.setAttribute('aria-selected', String(isPassword));
  }
  if (usernameField) usernameField.hidden = !isPassword;
  if (code) {
    code.type = isPassword ? 'password' : 'text';
    code.autocomplete = isPassword ? 'current-password' : 'one-time-code';
    code.setAttribute('autocapitalize', isPassword ? 'off' : 'characters');
    if (!isPassword && code.value) {
      const cleaned = tidyPairingInput(code.value);
      if (cleaned !== code.value) code.value = cleaned;
    }
  }
  applyLabels();
  say('');
  if (focusCode) {
    try { code?.focus(); } catch {}
  }
}

function applyLabels() {
  document.documentElement.lang = currentLang;
  const isPassword = authMode === 'password';
  const setText = (sel, val) => { const el = $(sel); if (el) el.textContent = val; };
  const setAttr = (sel, attr, val) => { const el = $(sel); if (el) el.setAttribute(attr, val); };

  setText('#web-subtitle', sayLang('RokBot · 网页版', 'RokBot · Web Client'));
  if (sessionState?.paired) {
    setText('#web-title', sayLang('已登录', 'Signed in'));
    setText('#web-device', sayLang(`这个浏览器已登录为“${sessionState.deviceName ?? ''}”。`, `This browser is signed in as “${sessionState.deviceName ?? ''}”.`));
  } else {
    setText('#web-title', sayLang('连接你的 RokBot', 'Connect your RokBot'));
  }
  setText('#web-lead', sayLang(
    '可以输入 6 位配对码，或直接输入管理员密码，登录你的工作区。',
    'Pair with a 6-character pairing code or sign in with your admin password.',
  ));
  setText('#web-mode-pairing', sayLang('配对码', 'Pairing code'));
  setText('#web-mode-password', sayLang('管理员密码', 'Admin password'));
  setText('#web-username-label', sayLang('用户名（可选）', 'Username (optional)'));
  setAttr('#web-username', 'placeholder', sayLang('默认管理员可留空', 'Leave blank for default admin'));
  setText('#web-code-label', isPassword ? sayLang('管理员密码', 'Admin password') : sayLang('配对码', 'Pairing code'));
  setAttr('#web-code', 'placeholder', isPassword
    ? sayLang('输入管理员密码', 'Enter admin password')
    : sayLang('输入配对码（如 HNJD3D）', 'Enter pairing code (e.g. HNJD3D)'));
  setText('#web-submit-label', sayLang('连接', 'Connect'));
  setText('#web-logout', sayLang('退出登录', 'Sign out'));
  setText('#web-password-toggle', sayLang('修改密码', 'Change password'));
  setText('#web-open', sayLang('进入网页版', 'Open Web Client'));
  setAttr('#web-current-password', 'placeholder', sayLang('当前密码', 'Current password'));
  setAttr('#web-new-password', 'placeholder', sayLang('新密码（至少 8 位）', 'New password (at least 8 characters)'));
  setAttr('#web-confirm-password', 'placeholder', sayLang('确认新密码', 'Confirm new password'));
  setText('#web-insecure', sayLang(
    '当前为 HTTP 连接；语音输入与浏览器通知需要 HTTPS 地址。',
    'This connection uses HTTP. Voice input and browser notifications require HTTPS.',
  ));
  if (langToggleBtn) {
    langToggleBtn.textContent = 'EN/中';
    langToggleBtn.setAttribute('aria-label', sayLang('Switch to English', '切换为中文'));
  }
  syncThemeMeta();
}

langToggleBtn?.addEventListener('click', () => {
  currentLang = currentLang === 'en' ? 'zh-CN' : 'en';
  try { localStorage.setItem(LANG_KEY, currentLang); } catch {}
  applyLabels();
});

themeToggleBtn?.addEventListener('click', () => {
  const currentTheme = document.documentElement.dataset.theme;
  const isDark = currentTheme === 'dark' || (currentTheme !== 'light' && matchMedia('(prefers-color-scheme: dark)').matches);
  const nextTheme = isDark ? 'light' : 'dark';
  try { localStorage.setItem(THEME_KEY, nextTheme); } catch {}
  document.documentElement.dataset.theme = nextTheme;
  syncThemeMeta();
});

matchMedia('(prefers-color-scheme: dark)').addEventListener('change', syncThemeMeta);

modePairingBtn?.addEventListener('click', () => applyMode('pairing', { focusCode: true }));
modePasswordBtn?.addEventListener('click', () => applyMode('password', { focusCode: true }));

async function call(path, body) {
  const response = await fetch(path, {
    method: body === undefined ? 'GET' : 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
    headers: { 'content-type': 'application/json', 'x-rokbot-web': '1' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const value = await response.json().catch(() => null);
  if (!response.ok) throw new Error(typeof value?.error === 'string' ? tr(value.error) : tr('请求失败 ({0})', response.status));
  return value;
}

function deviceName() {
  const agent = navigator.userAgent;
  const system = /iPhone/.test(agent) ? 'iPhone' : /iPad/.test(agent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1) ? 'iPad'
    : /Android/.test(agent) ? 'Android' : /Mac OS X/.test(agent) ? 'Mac' : /Windows/.test(agent) ? 'Windows' : /Linux/.test(agent) ? 'Linux' : '';
  const browser = /Edg\//.test(agent) ? 'Edge' : /Firefox\//.test(agent) ? 'Firefox' : /Chrome\//.test(agent) ? 'Chrome'
    : /Safari\//.test(agent) ? 'Safari' : '';
  return `${tr('网页版')} · ${[system, browser].filter(Boolean).join(' ') || tr('浏览器')}`.slice(0, 80);
}

let composing = false;
code.addEventListener('compositionstart', () => { composing = true; });
code.addEventListener('compositionend', () => {
  composing = false;
  if (authMode === 'pairing') {
    const cleaned = tidyPairingInput(code.value);
    if (cleaned !== code.value) code.value = cleaned;
  }
});
code.addEventListener('input', () => {
  if (!composing && authMode === 'pairing') {
    const cleaned = tidyPairingInput(code.value);
    if (cleaned !== code.value) code.value = cleaned;
  }
  if (!message.hidden) say('');
});

form.addEventListener('submit', async event => {
  event.preventDefault();
  if (composing) return;
  const username = authMode === 'password' ? (usernameInput?.value?.trim() || '') : '';
  const credential = authMode === 'password'
    ? (code.value ? (username ? { username, password: code.value } : { password: code.value }) : null)
    : buildWebPairCredential(code.value);
  if (!credential) {
    say(authMode === 'password'
      ? sayLang('请输入管理员密码。', 'Please enter the admin password.')
      : sayLang('请输入 6 位配对码。', 'Please enter the 6-character pairing code.'));
    code.focus();
    return;
  }
  $('.auth-talk').classList.add('pending');
  $('#web-submit').disabled = true;
  try {
    await call('/web/api/pair', {
      ...credential,
      deviceName: deviceName(),
      clientDeviceId: persistentClientDeviceId('web'),
    });
    // The click is the user gesture browsers require before asking about notifications.
    if (typeof Notification === 'function' && Notification.permission === 'default')
      await Promise.race([Notification.requestPermission().catch(() => {}), new Promise(resolve => setTimeout(resolve, 15000))]);
    location.assign(next());
  } catch (error) {
    say(error.message);
    $('.auth-talk').classList.remove('pending');
    $('#web-submit').disabled = false;
  }
});

$('#web-logout').addEventListener('click', async () => {
  $('#web-logout').disabled = true;
  try { await call('/web/api/logout', {}); location.reload(); }
  catch (error) { note(error.message); $('#web-logout').disabled = false; }
});
const pwForm = $('#web-password-form'), pwMsg = $('#web-password-message');
const sayPw = text => { if (!pwMsg) return; pwMsg.textContent = text; pwMsg.hidden = !text; };
$('#web-password-toggle')?.addEventListener('click', () => {
  if (!pwForm) return;
  pwForm.hidden = !pwForm.hidden;
  sayPw('');
  if (!pwForm.hidden) $('#web-current-password')?.focus();
});
pwForm?.addEventListener('submit', async event => {
  event.preventDefault();
  const currentPassword = $('#web-current-password')?.value || '';
  const newPassword = $('#web-new-password')?.value || '';
  const confirmPassword = $('#web-confirm-password')?.value || '';
  if (newPassword !== confirmPassword) { sayPw(tr('两次输入的新密码不一致。')); return; }
  const submitBtn = $('#web-password-submit');
  if (submitBtn) submitBtn.disabled = true;
  sayPw('');
  try {
    await call('/web/api/password', { currentPassword, newPassword });
    pwForm.reset();
    pwForm.hidden = true;
    note(tr('密码已更新，下次登录请使用新密码。'));
  } catch (error) {
    sayPw(error.message);
  } finally {
    if (submitBtn) submitBtn.disabled = false;
  }
});
$('#web-open').href = next();

const insecure = location.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
$('#web-insecure').hidden = !insecure;
const ticket = new URLSearchParams(location.hash.slice(1)).get('ticket');
if (ticket) history.replaceState(history.state, '', location.pathname + location.search);

applyMode('pairing');

async function redeem() {
  try { await call('/web/api/ticket', { ticket }); location.replace(next()); return true; }
  catch (error) { note(error.message); return false; }
}
async function start() {
  if (ticket && await redeem()) return;
  const session = await call('/web/api/session');
  sessionState = session;
  if (!session.available) {
    $('#web-lead').hidden = true;
    note(tr('网页版还没有启用。请管理员在 Host 管理页「网页版」上传界面包并启用。'));
  } else if (session.paired) {
    $('#web-lead').hidden = true;
    $('#web-paired').hidden = false;
    applyLabels();
  } else {
    form.hidden = false;
    applyLabels();
    if (new URLSearchParams(location.search).has('expired')) {
      say(tr('登录已失效，请重新输入配对码或管理员密码。'));
    }
    code.focus();
  }
}
try {
  await start();
} catch (error) {
  note(tr('无法连接 Host：{0}', error.message));
}
