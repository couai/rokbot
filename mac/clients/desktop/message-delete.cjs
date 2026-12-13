// Chat message long-press / right-click single & multi-select delete for Desktop (macOS,
// Windows, Linux) and Web clients.
// One implementation, two loaders:
//   - Desktop: required by message-delete-loader.cjs in preload, calling main-process IPC
//     (rokbot-local:list-messages, rokbot-local:delete-messages).
//   - Web: packaged as client/desktop/message-delete.js and initialized by bridge.js via
//     globalThis.RokBotMessageDelete, talking to Host /local/messages/list and /delete.
// Pure helpers have no DOM dependency and are exported for unit tests.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  if (root && typeof root === 'object') root.RokBotMessageDelete = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const STYLE_ATTR = 'data-rokbot-msg-delete-style';
  const MENU_ATTR = 'data-rokbot-msg-menu';
  const CONFIRM_ATTR = 'data-rokbot-msg-confirm';
  const BAR_ATTR = 'data-rokbot-msg-bar';
  const CHECK_ATTR = 'data-rokbot-msg-checkbox';
  const ROW_KEY_ATTR = 'data-rokbot-msg-key';

  const LONG_PRESS_MS = 520;
  const MOVE_SLOP_PX = 10;

  const TRANSCRIPT_SELECTOR = '.sand-virtual-transcript';
  const ROW_SELECTOR = [
    '.sand-transcript-row[data-row-key]',
    '.sand-virtual-transcript__row[data-row-key]',
    '.sand-virtual-transcript [data-row-key]',
    '.sand-message-action-anchor[data-role]',
    '.sand-message[data-role]',
  ].join(', ');
  const SKIP_SELECTOR = [
    '.rokbot-msg-menu',
    '.rokbot-msg-confirm__backdrop',
    '.rokbot-msg-select-bar',
    '[data-rokbot-msg-menu]',
    '[data-rokbot-msg-confirm]',
    '[data-rokbot-msg-bar]',
    '[role="dialog"]',
    '[role="alertdialog"]',
    '[role="menu"]',
    '[role="listbox"]',
    '.sand-agents-sidebar',
    '.rokbot-group-create__backdrop',
    '.rokbot-bot-profile',
  ].join(', ');

  const ICON_TRASH = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" '
    + 'stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
    + '<path d="M2.75 4.25h10.5"/>'
    + '<path d="M6.25 4.25V3a1 1 0 0 1 1-1h1.5a1 1 0 0 1 1 1v1.25"/>'
    + '<path d="M4.25 4.25l.55 8.1a1.25 1.25 0 0 0 1.25 1.15h3.9a1.25 1.25 0 0 0 1.25-1.15l.55-8.1"/>'
    + '</svg>';

  const ICON_SELECT = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" '
    + 'stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
    + '<path d="M2.25 5.25l1.35 1.35L5.85 4"/>'
    + '<path d="M7.5 5.25h6.25"/>'
    + '<path d="M2.25 10.75l1.35 1.35L5.85 9.5"/>'
    + '<path d="M7.5 10.75h6.25"/>'
    + '</svg>';

  const ICON_CHECK = '<svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" '
    + 'stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
    + '<path d="M3.25 8.5l3.1 3.1L12.75 4.75"/>'
    + '</svg>';

  function safeStr(v) {
    if (typeof v !== 'string') return '';
    const t = v.trim();
    if (!t || t === 'null' || t === 'undefined') return '';
    return t;
  }

  function normalizeText(s) {
    return safeStr(s).replace(/\s+/g, ' ').toLowerCase();
  }

  function normalizeMessages(items) {
    if (!Array.isArray(items)) return [];
    const out = [];
    for (const raw of items) {
      if (!raw || typeof raw !== 'object') continue;
      const id = safeStr(raw.id);
      if (!id) continue;
      const kind = safeStr(raw.kind);
      const role = safeStr(raw.role) || (kind === 'message' || kind === 'user-attachment' ? 'user' : 'assistant');
      const text = safeStr(raw.text);
      const senderName = safeStr(raw.senderName);
      const timestampMs = Number.isFinite(raw.timestampMs) ? raw.timestampMs : 0;
      out.push({ id, kind, role, text, senderName, timestampMs });
    }
    return out;
  }

  function candidateKeys(rowKey) {
    const k = safeStr(rowKey);
    if (!k) return [];
    const out = [k];
    for (const prefix of ['message:', 'send-message:', 'user-attachment:', 'row:', 'entry:']) {
      if (k.startsWith(prefix) && k.length > prefix.length) out.push(k.slice(prefix.length));
    }
    const colon = k.lastIndexOf(':');
    if (colon > 0 && colon < k.length - 1) out.push(k.slice(colon + 1));
    return out;
  }

  function matchMessageEntry(messages, touchedText, roleHint = '') {
    const list = Array.isArray(messages) ? messages : [];
    const needle = normalizeText(touchedText);
    if (!needle) return null;
    const role = safeStr(roleHint);

    let best = null;
    let bestScore = 0;
    for (const m of list) {
      const hay = normalizeText(m?.text || '');
      if (!hay) continue;
      let score = 0;
      if (hay === needle) score = 1000;
      else if (hay.includes(needle)) score = 700 - Math.min(200, Math.abs(hay.length - needle.length));
      else if (needle.includes(hay) && hay.length >= 6) score = 500 + Math.min(200, hay.length);
      else {
        const prefix = needle.slice(0, Math.min(24, needle.length));
        if (prefix.length >= 6 && hay.includes(prefix)) score = 300;
      }
      if (score > 0 && role && m.role === role) score += 40;
      if (score > bestScore) {
        bestScore = score;
        best = m;
      }
    }
    return best;
  }

  const isMediaTextSummary = s => {
    const t = safeStr(s);
    return t === '[图片]' || t === '[视频]' || t === '[语音]' || t === '[附件]' || t === '[消息]'
      || t.startsWith('[图片] ') || t.startsWith('[附件] ');
  };

  function resolveMessageIdFromRow({ rowKey = '', text = '', role = '', hasMedia = false } = {}, messages = []) {
    const list = Array.isArray(messages) ? messages : [];
    const byId = new Map();
    for (const m of list) {
      if (m && typeof m.id === 'string' && m.id) byId.set(m.id, m);
    }
    for (const k of candidateKeys(rowKey)) {
      if (byId.has(k)) return byId.get(k);
    }
    const matched = matchMessageEntry(list, text, role);
    if (matched) return matched;
    if (hasMedia) {
      const cleanRole = safeStr(role);
      const mediaCand = list.find(m => (!cleanRole || m.role === cleanRole) && isMediaTextSummary(m.text))
        || list.find(m => isMediaTextSummary(m.text));
      if (mediaCand) return mediaCand;
    }
    const rawKey = safeStr(rowKey);
    return rawKey ? { id: rawKey, role: safeStr(role), text: safeStr(text) } : null;
  }

  function formatDeleteConfirmText({ count = 1, preview = '', isZh = false } = {}) {
    const n = Math.max(1, Math.floor(Number(count) || 1));
    const snippet = safeStr(preview);
    const shortPreview = snippet.length > 72 ? `${snippet.slice(0, 69)}...` : snippet;
    if (isZh) {
      return {
        title: n === 1 ? '删除这条消息？' : `删除选中的 ${n} 条消息？`,
        body: n === 1 && shortPreview
          ? `“${shortPreview}”将从该 Bot 的历史记录中永久删除，无法恢复。`
          : `选中的 ${n} 条消息将从该 Bot 的历史记录中永久删除，无法恢复。`,
        cancel: '取消',
        confirm: n === 1 ? '删除' : `删除 (${n})`,
      };
    }
    return {
      title: n === 1 ? 'Delete this message?' : `Delete ${n} selected messages?`,
      body: n === 1 && shortPreview
        ? `"${shortPreview}" will be permanently removed from this Bot's conversation history.`
        : `${n} selected messages will be permanently removed from this Bot's conversation history.`,
      cancel: 'Cancel',
      confirm: n === 1 ? 'Delete' : `Delete (${n})`,
    };
  }

  const STYLES = `
[${MENU_ATTR}] {
  position: fixed;
  z-index: 2147483000;
  min-width: 196px;
  padding: 5px;
  border-radius: var(--sand-menu-radius, 16px);
  background: var(--sand-bg-elevated, var(--cursor-bg-elevated, #ffffff));
  color: var(--sand-text-primary, var(--cursor-text-primary, #1c1c1c));
  border: 1px solid var(--sand-border-secondary-translucent, var(--cursor-stroke-secondary, rgba(28, 28, 28, 0.12)));
  box-shadow: var(--cursor-box-shadow-lg, 0 12px 32px rgba(0, 0, 0, 0.14), 0 2px 6px rgba(0, 0, 0, 0.06));
  font-family: var(--cursor-font-family-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
}
html.dark [${MENU_ATTR}],
html[data-theme*="dark"] [${MENU_ATTR}],
.cursor-dark [${MENU_ATTR}],
[data-theme="dark"] [${MENU_ATTR}] {
  background: var(--sand-bg-elevated, var(--cursor-bg-elevated, #222226));
  color: var(--sand-text-primary, var(--cursor-text-primary, #f5f5f7));
  border-color: var(--sand-border-secondary-translucent, rgba(255, 255, 255, 0.14));
  box-shadow: 0 18px 42px rgba(0, 0, 0, 0.48);
}
.rokbot-msg-menu__divider {
  height: 1px;
  margin: 4px 8px;
  background: var(--ui-menu-divider-color, var(--sand-border-tertiary-translucent, rgba(28, 28, 28, 0.08)));
}
.rokbot-msg-menu__item {
  width: 100%;
  min-height: var(--sand-menu-row-height, 32px);
  display: flex;
  align-items: center;
  gap: var(--sand-menu-row-gap, 8px);
  padding: 6px 10px;
  border: 0;
  border-radius: var(--sand-menu-row-radius, 10px);
  background: transparent;
  color: inherit;
  font-size: var(--sand-menu-font-size, 14px);
  line-height: var(--sand-menu-line-height, 20px);
  font-weight: 400;
  text-align: left;
  cursor: pointer;
}
.rokbot-msg-menu__item:hover,
.rokbot-msg-menu__item[data-highlighted] {
  background: var(--sand-bg-hover, var(--cursor-bg-hover, rgba(28, 28, 28, 0.06)));
}
.rokbot-msg-menu__item--danger,
.rokbot-msg-menu__item--danger [data-component="menu-item-left"],
.rokbot-msg-menu__item--danger [data-component="menu-item-label"] {
  color: var(--sand-text-red-primary, var(--cursor-danger, #cd2834)) !important;
}
html.dark .rokbot-msg-menu__item--danger,
html.dark .rokbot-msg-menu__item--danger [data-component="menu-item-left"],
html.dark .rokbot-msg-menu__item--danger [data-component="menu-item-label"],
html[data-theme*="dark"] .rokbot-msg-menu__item--danger,
.cursor-dark .rokbot-msg-menu__item--danger,
[data-theme="dark"] .rokbot-msg-menu__item--danger {
  color: var(--cursor-danger, #ff6161) !important;
}
.rokbot-msg-confirm__backdrop {
  position: fixed;
  inset: 0;
  z-index: 2147483050;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  background: var(--sand-bg-scrim, rgba(0, 0, 0, 0.48));
  backdrop-filter: blur(4px);
}
.rokbot-msg-confirm__dialog {
  width: min(400px, calc(100vw - 32px));
  padding: var(--cursor-spacing-4, 18px) 20px;
  border-radius: var(--cursor-radius-xl, 16px);
  background: var(--sand-bg-elevated, var(--cursor-bg-elevated, #ffffff));
  color: var(--sand-text-primary, var(--cursor-text-primary, #1c1c1c));
  border: 1px solid var(--sand-border-secondary-translucent, var(--cursor-stroke-secondary, rgba(28, 28, 28, 0.12)));
  box-shadow: var(--cursor-box-shadow-lg, 0 22px 48px rgba(0, 0, 0, 0.20));
  font-family: var(--cursor-font-family-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
}
html.dark .rokbot-msg-confirm__dialog,
html[data-theme*="dark"] .rokbot-msg-confirm__dialog,
.cursor-dark .rokbot-msg-confirm__dialog,
[data-theme="dark"] .rokbot-msg-confirm__dialog {
  background: var(--sand-bg-elevated, var(--cursor-bg-elevated, #202024));
  color: var(--sand-text-primary, var(--cursor-text-primary, #f5f5f7));
  border-color: var(--sand-border-secondary-translucent, rgba(255, 255, 255, 0.14));
}
.rokbot-msg-confirm__title {
  margin: 0 0 8px;
  font-size: var(--sand-font-size-xl, 17px);
  font-weight: 600;
  line-height: 1.35;
}
.rokbot-msg-confirm__body {
  margin: 0 0 18px;
  font-size: var(--sand-font-size-base, 14px);
  line-height: 1.48;
  color: var(--sand-text-secondary, var(--cursor-text-secondary, rgba(28, 28, 28, 0.7)));
  word-break: break-word;
}
.rokbot-msg-confirm__actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}
.rokbot-msg-btn {
  border: 1px solid var(--sand-border-secondary-translucent, rgba(28, 28, 28, 0.12));
  border-radius: var(--sand-menu-row-radius, 10px);
  min-height: 34px;
  padding: 6px 14px;
  font-size: var(--sand-font-size-base, 14px);
  font-weight: 500;
  cursor: pointer;
  background: var(--sand-bg-secondary, rgba(28, 28, 28, 0.06));
  color: var(--sand-text-primary, inherit);
}
.rokbot-msg-btn:hover:not(:disabled) {
  background: var(--sand-bg-secondary-hover, rgba(28, 28, 28, 0.10));
}
.rokbot-msg-btn:disabled {
  opacity: 0.42;
  cursor: not-allowed;
}
.rokbot-msg-btn--danger {
  border-color: transparent;
  background: var(--sand-bg-red-primary, #e72e3b);
  color: #ffffff;
}
.rokbot-msg-btn--danger:hover:not(:disabled) {
  background: var(--sand-bg-red-primary-hover, #c82532);
}
.rokbot-msg-selecting [${ROW_KEY_ATTR}] {
  position: relative;
  padding-left: 44px !important;
  box-sizing: border-box;
  cursor: pointer;
  transition: background-color 120ms ease;
}
.rokbot-msg-row--selected {
  background: var(--sand-bg-hover, rgba(28, 28, 28, 0.06)) !important;
  border-radius: 12px;
}
html.dark .rokbot-msg-row--selected,
html[data-theme*="dark"] .rokbot-msg-row--selected,
.cursor-dark .rokbot-msg-row--selected,
[data-theme="dark"] .rokbot-msg-row--selected {
  background: var(--sand-bg-hover, rgba(255, 255, 255, 0.08)) !important;
}
[${CHECK_ATTR}] {
  position: absolute;
  left: 12px;
  top: 14px;
  width: 20px;
  height: 20px;
  border-radius: 999px;
  border: 1.5px solid var(--sand-border-secondary-translucent, rgba(28, 28, 28, 0.28));
  background: var(--sand-bg-elevated, var(--cursor-bg-elevated, #ffffff));
  color: transparent;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  pointer-events: none;
  z-index: 4;
  transition: background-color 120ms ease, border-color 120ms ease, transform 120ms ease;
}
html.dark [${CHECK_ATTR}],
html[data-theme*="dark"] [${CHECK_ATTR}],
.cursor-dark [${CHECK_ATTR}],
[data-theme="dark"] [${CHECK_ATTR}] {
  border-color: var(--sand-border-secondary-translucent, rgba(255, 255, 255, 0.30));
  background: var(--sand-bg-elevated, var(--cursor-bg-elevated, #242428));
}
.rokbot-msg-row--selected [${CHECK_ATTR}] {
  border-color: var(--sand-bg-primary, #1c1c1c);
  background: var(--sand-bg-primary, #1c1c1c);
  color: var(--sand-text-inverted, #ffffff);
}
html.dark .rokbot-msg-row--selected [${CHECK_ATTR}],
html[data-theme*="dark"] .rokbot-msg-row--selected [${CHECK_ATTR}],
.cursor-dark .rokbot-msg-row--selected [${CHECK_ATTR}],
[data-theme="dark"] .rokbot-msg-row--selected [${CHECK_ATTR}] {
  border-color: var(--sand-bg-primary, #f5f5f7);
  background: var(--sand-bg-primary, #f5f5f7);
  color: var(--sand-text-inverted, #1c1c1c);
}
.rokbot-msg-select-bar {
  position: fixed;
  left: 50%;
  bottom: max(18px, env(safe-area-inset-bottom, 18px));
  transform: translateX(-50%);
  z-index: 2147482950;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 10px 8px 16px;
  border-radius: 999px;
  background: var(--sand-bg-elevated, var(--cursor-bg-elevated, #ffffff));
  color: var(--sand-text-primary, var(--cursor-text-primary, #1c1c1c));
  border: 1px solid var(--sand-border-secondary-translucent, rgba(28, 28, 28, 0.14));
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.14);
  font-family: var(--cursor-font-family-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
  backdrop-filter: blur(18px);
  max-width: calc(100vw - 24px);
}
html.dark .rokbot-msg-select-bar,
html[data-theme*="dark"] .rokbot-msg-select-bar,
.cursor-dark .rokbot-msg-select-bar,
[data-theme="dark"] .rokbot-msg-select-bar {
  background: var(--sand-bg-elevated, var(--cursor-bg-elevated, #222226));
  color: var(--sand-text-primary, var(--cursor-text-primary, #f5f5f7));
  border-color: var(--sand-border-secondary-translucent, rgba(255, 255, 255, 0.14));
}
.rokbot-msg-select-bar .rokbot-msg-btn {
  border-radius: 999px;
}
.rokbot-msg-select-bar__count {
  font-size: var(--sand-font-size-base, 14px);
  font-weight: 500;
  color: var(--sand-text-secondary, inherit);
  white-space: nowrap;
  padding-right: 4px;
}
`;

  function installMessageDelete({
    document: doc,
    window: win,
    locale = '',
    getViewingAgentId,
    listMessages,
    deleteMessages,
  } = {}) {
    if (!doc || !win || typeof listMessages !== 'function' || typeof deleteMessages !== 'function') {
      return { handleBack: () => false, isSelecting: () => false, exitMultiSelect: () => {}, destroy: () => {} };
    }

    const isZhNow = () => {
      const raw = safeStr(locale) || safeStr(doc.documentElement?.lang) || safeStr(win.navigator?.language);
      return raw.toLowerCase().startsWith('zh');
    };
    const t = (zh, en) => (isZhNow() ? zh : en);

    if (!doc.querySelector(`style[${STYLE_ATTR}]`)) {
      const style = doc.createElement('style');
      style.setAttribute(STYLE_ATTR, '1');
      style.textContent = STYLES;
      (doc.head || doc.documentElement).appendChild(style);
    }

    let menuEl = null;
    let confirmEl = null;
    let barEl = null;
    let selecting = false;
    let selectingAgentId = '';
    let loadedMessages = [];
    const selectedIds = new Set();
    let suppressClickUntil = 0;
    let pressTimer = null;
    let pressState = null;
    let rafPending = false;
    let pendingMenuContext = null;
    let fallbackMenuTimer = null;

    const findRow = target => {
      if (!target || typeof target.closest !== 'function') return null;
      if (target.closest(SKIP_SELECTOR)) return null;
      const transcript = target.closest(TRANSCRIPT_SELECTOR);
      if (!transcript) return null;
      const anchor = target.closest(ROW_SELECTOR);
      if (!anchor) return null;
      return anchor.closest('.sand-transcript-row[data-row-key], .sand-virtual-transcript__row[data-row-key], [data-row-key]') || anchor;
    };

    const extractRowInfo = rowEl => {
      if (!rowEl) return { rowKey: '', role: '', text: '', hasMedia: false };
      const keyHolder = rowEl.hasAttribute?.('data-row-key') ? rowEl : rowEl.querySelector?.('[data-row-key]');
      const rowKey = safeStr(keyHolder?.getAttribute?.('data-row-key') || rowEl.dataset?.rowKey);
      const roleEl = rowEl.hasAttribute?.('data-role') ? rowEl : rowEl.querySelector?.('[data-role]');
      const role = safeStr(roleEl?.getAttribute?.('data-role') || roleEl?.dataset?.role);
      const text = safeStr(rowEl.innerText || rowEl.textContent);
      const hasMedia = Boolean(
        rowEl.querySelector?.('img, video, audio, [data-component*="image"], [data-component*="media"], [data-component*="attachment"]')
      );
      return { rowKey, role, text, hasMedia };
    };

    const activeAgent = () => {
      if (typeof getViewingAgentId === 'function') {
        const id = safeStr(getViewingAgentId());
        if (id) return id;
      }
      for (const sel of [
        '.sand-agents-sidebar .sand-agent-item[aria-current="page"]',
        '.sand-agents-sidebar .sand-agent-item[data-active="true"]',
        '.sand-agents-sidebar .sand-agent-item[aria-selected="true"]',
      ]) {
        const id = safeStr(doc.querySelector(sel)?.dataset?.agentId);
        if (id) return id;
      }
      return '';
    };

    const closeMenu = () => {
      if (menuEl) {
        menuEl.remove();
        menuEl = null;
      }
    };

    const closeConfirm = () => {
      if (confirmEl) {
        confirmEl.remove();
        confirmEl = null;
      }
    };

    const clearPressTimer = () => {
      if (pressTimer) {
        win.clearTimeout(pressTimer);
        pressTimer = null;
      }
      pressState = null;
    };

    const syncTranscriptCheckboxes = () => {
      rafPending = false;
      const transcript = doc.querySelector(TRANSCRIPT_SELECTOR);
      if (!transcript) return;
      if (!selecting) {
        transcript.classList.remove('rokbot-msg-selecting');
        for (const box of transcript.querySelectorAll(`[${CHECK_ATTR}]`)) box.remove();
        for (const el of transcript.querySelectorAll('.rokbot-msg-row--selected')) {
          el.classList.remove('rokbot-msg-row--selected');
        }
        for (const el of transcript.querySelectorAll(`[${ROW_KEY_ATTR}]`)) {
          el.removeAttribute(ROW_KEY_ATTR);
        }
        return;
      }
      transcript.classList.add('rokbot-msg-selecting');
      const rows = transcript.querySelectorAll(
        '.sand-transcript-row[data-row-key], .sand-virtual-transcript__row[data-row-key], [data-row-key]'
      );
      for (const row of rows) {
        const info = extractRowInfo(row);
        const resolved = resolveMessageIdFromRow(info, loadedMessages);
        const id = resolved?.id || info.rowKey;
        if (!id) continue;
        row.setAttribute(ROW_KEY_ATTR, id);
        let box = row.querySelector(`[${CHECK_ATTR}]`);
        if (!box) {
          box = doc.createElement('span');
          box.setAttribute(CHECK_ATTR, '1');
          box.innerHTML = ICON_CHECK;
          row.appendChild(box);
        }
        row.classList.toggle('rokbot-msg-row--selected', selectedIds.has(id));
      }
    };

    const scheduleSync = () => {
      if (rafPending) return;
      rafPending = true;
      (win.requestAnimationFrame || (fn => win.setTimeout(fn, 16)))(syncTranscriptCheckboxes);
    };

    const updateBar = () => {
      if (!barEl) return;
      const count = selectedIds.size;
      const countEl = barEl.querySelector('.rokbot-msg-select-bar__count');
      const toggleAllBtn = barEl.querySelector('[data-action="toggle-all"]');
      const delBtn = barEl.querySelector('[data-action="confirm-multi"]');
      if (countEl) countEl.textContent = t(`已选 ${count} 条`, `${count} selected`);
      if (toggleAllBtn) {
        const allCount = loadedMessages.length;
        const allSelected = allCount > 0 && loadedMessages.every(m => selectedIds.has(m.id));
        toggleAllBtn.textContent = allSelected ? t('取消全选', 'Clear') : t('全选', 'Select all');
      }
      if (delBtn) {
        delBtn.textContent = t(`删除 (${count})`, `Delete (${count})`);
        delBtn.disabled = count === 0;
      }
    };

    const exitMultiSelect = () => {
      selecting = false;
      selectingAgentId = '';
      selectedIds.clear();
      if (barEl) {
        barEl.remove();
        barEl = null;
      }
      syncTranscriptCheckboxes();
    };

    const showConfirm = ({ count, preview, onConfirm }) => {
      closeConfirm();
      const copy = formatDeleteConfirmText({ count, preview, isZh: isZhNow() });
      const backdrop = doc.createElement('div');
      backdrop.className = 'rokbot-msg-confirm__backdrop';
      backdrop.setAttribute(CONFIRM_ATTR, '1');

      const dialog = doc.createElement('div');
      dialog.className = 'rokbot-msg-confirm__dialog';
      dialog.setAttribute('data-component', 'base-alert-dialog-popup');
      dialog.setAttribute('role', 'alertdialog');
      dialog.setAttribute('aria-modal', 'true');

      const title = doc.createElement('h3');
      title.className = 'rokbot-msg-confirm__title';
      title.textContent = copy.title;

      const body = doc.createElement('p');
      body.className = 'rokbot-msg-confirm__body';
      body.textContent = copy.body;

      const actions = doc.createElement('div');
      actions.className = 'rokbot-msg-confirm__actions';

      const cancelBtn = doc.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'rokbot-msg-btn';
      cancelBtn.textContent = copy.cancel;
      cancelBtn.addEventListener('click', closeConfirm);

      const confirmBtn = doc.createElement('button');
      confirmBtn.type = 'button';
      confirmBtn.className = 'rokbot-msg-btn rokbot-msg-btn--danger';
      confirmBtn.textContent = copy.confirm;
      confirmBtn.addEventListener('click', async () => {
        confirmBtn.disabled = true;
        cancelBtn.disabled = true;
        try {
          await onConfirm();
          closeConfirm();
        } catch (err) {
          body.textContent = err?.message || t('删除失败，请重试。', 'Failed to delete message.');
          confirmBtn.disabled = false;
          cancelBtn.disabled = false;
        }
      });

      actions.append(cancelBtn, confirmBtn);
      dialog.append(title, body, actions);
      backdrop.appendChild(dialog);
      backdrop.addEventListener('click', e => {
        if (e.target === backdrop && !cancelBtn.disabled) closeConfirm();
      });
      doc.body.appendChild(backdrop);
      confirmEl = backdrop;
    };

    const loadAgentMessages = async agentId => {
      const res = await listMessages({ agentId, limit: 200 });
      const raw = Array.isArray(res) ? res : (Array.isArray(res?.messages) ? res.messages : []);
      loadedMessages = normalizeMessages(raw);
      return loadedMessages;
    };

    const runSingleDelete = async rowInfo => {
      const agentId = activeAgent();
      if (!agentId) return;
      const messages = await loadAgentMessages(agentId);
      const target = resolveMessageIdFromRow(rowInfo, messages);
      if (!target?.id) return;
      showConfirm({
        count: 1,
        preview: target.text || rowInfo.text,
        onConfirm: async () => {
          await deleteMessages({ agentId, ids: [target.id] });
        },
      });
    };

    const enterMultiSelect = async rowInfo => {
      const agentId = activeAgent();
      if (!agentId) return;
      await loadAgentMessages(agentId);
      const initial = resolveMessageIdFromRow(rowInfo, loadedMessages);
      selecting = true;
      selectingAgentId = agentId;
      selectedIds.clear();
      if (initial?.id) selectedIds.add(initial.id);

      if (barEl) barEl.remove();
      const bar = doc.createElement('div');
      bar.className = 'rokbot-msg-select-bar';
      bar.setAttribute(BAR_ATTR, '1');

      const countEl = doc.createElement('span');
      countEl.className = 'rokbot-msg-select-bar__count';

      const toggleAllBtn = doc.createElement('button');
      toggleAllBtn.type = 'button';
      toggleAllBtn.className = 'rokbot-msg-btn';
      toggleAllBtn.dataset.action = 'toggle-all';
      toggleAllBtn.addEventListener('click', () => {
        const allSelected = loadedMessages.length > 0 && loadedMessages.every(m => selectedIds.has(m.id));
        selectedIds.clear();
        if (!allSelected) {
          for (const m of loadedMessages) selectedIds.add(m.id);
        }
        updateBar();
        syncTranscriptCheckboxes();
      });

      const cancelBtn = doc.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'rokbot-msg-btn';
      cancelBtn.textContent = t('取消', 'Cancel');
      cancelBtn.addEventListener('click', exitMultiSelect);

      const delBtn = doc.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'rokbot-msg-btn rokbot-msg-btn--danger';
      delBtn.dataset.action = 'confirm-multi';
      delBtn.addEventListener('click', () => {
        if (selectedIds.size === 0) return;
        const ids = [...selectedIds];
        showConfirm({
          count: ids.length,
          onConfirm: async () => {
            await deleteMessages({ agentId: selectingAgentId || activeAgent(), ids });
            exitMultiSelect();
          },
        });
      });

      bar.append(countEl, toggleAllBtn, cancelBtn, delBtn);
      doc.body.appendChild(bar);
      barEl = bar;
      updateBar();
      syncTranscriptCheckboxes();
    };

    const dismissOfficialMenus = () => {
      try {
        const popup = doc.querySelector('[data-component="menu-popup"][data-open], [data-component="menu-popup"]:not([data-closed])');
        if (popup && typeof popup.dispatchEvent === 'function' && typeof win.KeyboardEvent === 'function') {
          popup.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true, cancelable: true }));
        }
        if (typeof win.KeyboardEvent === 'function') {
          doc.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true, cancelable: true }));
        }
        const backdrop = doc.querySelector('[data-component="menu-backdrop"]');
        if (backdrop && typeof backdrop.click === 'function') backdrop.click();
      } catch {}
    };

    const buildMenuRowElement = (sampleItem, { action, label, iconHtml, danger = false, onSelect }) => {
      if (sampleItem && typeof sampleItem.cloneNode === 'function'
          && sampleItem.querySelector?.('[data-component="menu-item-label"]')) {
        const cloned = sampleItem.cloneNode(true);
        cloned.removeAttribute('id');
        cloned.removeAttribute('data-highlighted');
        cloned.setAttribute('role', 'menuitem');
        cloned.setAttribute('data-rokbot-msg-injected', '1');
        cloned.dataset.action = action;
        if (danger) cloned.classList.add('rokbot-msg-menu__item--danger');
        const labelEl = cloned.querySelector('[data-component="menu-item-label"]');
        if (labelEl) labelEl.textContent = label;
        const leftEl = cloned.querySelector('[data-component="menu-item-left"]');
        if (leftEl) leftEl.innerHTML = iconHtml;
        const descEl = cloned.querySelector('[data-component="menu-item-description"]');
        if (descEl) descEl.remove();
        const trailEl = cloned.querySelector('[data-component="menu-item-trailing"], [data-component="menu-item-right"]');
        if (trailEl) trailEl.remove();
        cloned.addEventListener('mouseenter', () => cloned.setAttribute('data-highlighted', ''));
        cloned.addEventListener('mouseleave', () => cloned.removeAttribute('data-highlighted'));
        cloned.addEventListener('click', ev => {
          ev.stopPropagation();
          onSelect();
        });
        return cloned;
      }

      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.setAttribute('role', 'menuitem');
      btn.setAttribute('data-rokbot-msg-injected', '1');
      const baseClass = sampleItem?.className || '';
      btn.className = baseClass
        ? `${baseClass} rokbot-msg-menu__item${danger ? ' rokbot-msg-menu__item--danger' : ''}`
        : `rokbot-msg-menu__item${danger ? ' rokbot-msg-menu__item--danger' : ''}`;
      btn.dataset.action = action;
      btn.innerHTML = `<span data-component="menu-item-left">${iconHtml}</span><span data-component="menu-item-label">${label}</span>`;
      btn.addEventListener('click', ev => {
        ev.stopPropagation();
        onSelect();
      });
      return btn;
    };

    const makeMenuItems = (rowInfo, sampleItem) => {
      const multiItem = buildMenuRowElement(sampleItem, {
        action: 'multi',
        label: t('多选', 'Select'),
        iconHtml: ICON_SELECT,
        danger: false,
        onSelect: () => {
          closeMenu();
          dismissOfficialMenus();
          void enterMultiSelect(rowInfo);
        },
      });

      const singleItem = buildMenuRowElement(sampleItem, {
        action: 'single',
        label: t('删除', 'Delete'),
        iconHtml: ICON_TRASH,
        danger: true,
        onSelect: () => {
          closeMenu();
          dismissOfficialMenus();
          void runSingleDelete(rowInfo);
        },
      });

      return { multiItem, singleItem };
    };

    const REACTION_STRIP_SELECTOR = '[data-component="quick-reaction-row-more"], [data-component="emoji-picker-cell"], [data-component="quick-reaction-pill"]';

    const injectIntoOfficialMenus = () => {
      if (!pendingMenuContext || Date.now() - pendingMenuContext.at > 2500 || !activeAgent()) {
        return false;
      }
      const candidates = doc.querySelectorAll(
        `[data-component="menu-list"], [data-component="menu-popup"][data-open] [role="menu"], [role="menu"]:not([${MENU_ATTR}])`
      );
      let injectedAny = false;
      for (const candidate of candidates) {
        if (!candidate || candidate.closest?.(`[${MENU_ATTR}], [data-closed], [data-ending-style]`)) continue;
        const listEl = candidate.matches?.('[data-component="menu-list"]')
          ? candidate
          : (candidate.querySelector?.('[data-component="menu-list"]') || candidate);
        if (!listEl || listEl.closest?.('[data-closed], [data-ending-style]')) continue;
        if (listEl.querySelector?.('[data-rokbot-msg-injected="1"]')) {
          injectedAny = true;
          continue;
        }
        const hasReactionStrip = Boolean(listEl.querySelector?.('[data-component="quick-reaction-row-more"]'));
        const siblingItems = [...listEl.querySelectorAll('[role="menuitem"], [data-component="menu-row"]')]
          .filter(el => !el.matches?.(REACTION_STRIP_SELECTOR));
        // Skip standalone emoji quick-reaction strips (e.g. hover smiley Reactions popup),
        // while still injecting into right-click Message actions popups that render reactions alongside menu rows.
        if (hasReactionStrip && siblingItems.length === 0 && pendingMenuContext.source !== 'contextmenu') continue;
        const sampleItem = siblingItems[siblingItems.length - 1] || null;
        if (!sampleItem && !hasReactionStrip) continue;

        const sampleSection = sampleItem?.closest?.('[data-menu-section]') || null;
        const sampleSep = listEl.querySelector('[data-component="menu-separator"], [role="separator"]');
        const sep = sampleSep && typeof sampleSep.cloneNode === 'function'
          ? sampleSep.cloneNode(true)
          : doc.createElement('div');
        sep.setAttribute('role', 'separator');
        sep.setAttribute('data-rokbot-msg-injected', '1');
        if (!sampleSep) {
          sep.className = 'rokbot-msg-menu__divider';
        } else if (!sampleSection && sep.hasAttribute?.('data-menu-section-divider')) {
          sep.removeAttribute('data-menu-section-divider');
        }
        const { multiItem, singleItem } = makeMenuItems(pendingMenuContext.rowInfo, sampleItem);
        if (sampleSection && typeof sampleSection.cloneNode === 'function' && sampleSection.parentNode) {
          const injectedSection = sampleSection.cloneNode(false);
          injectedSection.removeAttribute?.('id');
          injectedSection.setAttribute('data-rokbot-msg-injected-section', '1');
          injectedSection.append(multiItem, singleItem);
          sampleSection.parentNode.append(sep, injectedSection);
        } else {
          const targetContainer = sampleItem?.parentNode || listEl;
          targetContainer.append(sep, multiItem, singleItem);
        }
        injectedAny = true;
      }
      if (injectedAny) {
        closeMenu();
        if (fallbackMenuTimer) {
          win.clearTimeout(fallbackMenuTimer);
          fallbackMenuTimer = null;
        }
      }
      return injectedAny;
    };

    const openMenuAt = (x, y, rowInfo) => {
      if (!activeAgent()) return;
      closeMenu();
      const menu = doc.createElement('div');
      menu.setAttribute(MENU_ATTR, '1');
      menu.setAttribute('data-component', 'menu-popup');
      menu.setAttribute('data-open', '');
      menu.className = 'rokbot-msg-menu';
      menu.setAttribute('role', 'menu');

      const list = doc.createElement('div');
      list.setAttribute('data-component', 'menu-list');
      const { multiItem, singleItem } = makeMenuItems(rowInfo, null);
      list.append(multiItem, singleItem);
      menu.appendChild(list);
      doc.body.appendChild(menu);
      const vw = win.innerWidth || 1024;
      const vh = win.innerHeight || 768;
      const rect = menu.getBoundingClientRect ? menu.getBoundingClientRect() : { width: 210, height: 96 };
      const left = Math.max(12, Math.min(x, vw - (rect.width || 210) - 12));
      const top = Math.max(12, Math.min(y, vh - (rect.height || 96) - 12));
      menu.style.left = `${Math.round(left)}px`;
      menu.style.top = `${Math.round(top)}px`;
      menuEl = menu;
    };

    const triggerContextMenuOrFallback = (startX, startY, row, rowInfo) => {
      pendingMenuContext = { rowInfo, at: Date.now(), source: 'contextmenu' };
      if (fallbackMenuTimer) {
        win.clearTimeout(fallbackMenuTimer);
        fallbackMenuTimer = null;
      }
      try {
        if (typeof win.MouseEvent === 'function' && row?.dispatchEvent) {
          row.dispatchEvent(new win.MouseEvent('contextmenu', {
            bubbles: true,
            cancelable: true,
            clientX: startX,
            clientY: startY,
            button: 2,
          }));
        }
      } catch {}
      injectIntoOfficialMenus();
      fallbackMenuTimer = win.setTimeout(() => {
        fallbackMenuTimer = null;
        if (!injectIntoOfficialMenus() && !menuEl) {
          openMenuAt(startX, startY, rowInfo);
        }
      }, 180);
    };

    const onContextMenu = event => {
      if (selecting) return;
      const row = findRow(event.target);
      if (!row || !activeAgent()) return;
      const rowInfo = extractRowInfo(row);
      const startX = event.clientX || 24;
      const startY = event.clientY || 24;
      pendingMenuContext = { rowInfo, at: Date.now(), source: 'contextmenu' };
      if (fallbackMenuTimer) {
        win.clearTimeout(fallbackMenuTimer);
        fallbackMenuTimer = null;
      }
      // Do NOT preventDefault/stopPropagation on native contextmenu so Sand opens its official
      // reaction + Reply/Copy menu; inject our Select/Delete items cleanly once it mounts.
      (win.requestAnimationFrame || (fn => win.setTimeout(fn, 16)))(() => injectIntoOfficialMenus());
      fallbackMenuTimer = win.setTimeout(() => {
        fallbackMenuTimer = null;
        if (!injectIntoOfficialMenus() && !menuEl) {
          openMenuAt(startX, startY, rowInfo);
        }
      }, 180);
    };

    const maybeArmHoverMenuContext = target => {
      if (selecting || !activeAgent()) return;
      const hoverBtn = target?.closest?.('.sand-message-hover-actions button, .sand-message-hover-actions__button');
      if (!hoverBtn) return;
      const row = findRow(hoverBtn);
      if (!row) return;
      pendingMenuContext = { rowInfo: extractRowInfo(row), at: Date.now(), source: 'hover' };
      (win.requestAnimationFrame || (fn => win.setTimeout(fn, 16)))(() => injectIntoOfficialMenus());
    };

    const onPointerDown = event => {
      if (menuEl && !menuEl.contains(event.target)) closeMenu();
      clearPressTimer();
      if (selecting) return;
      if (event.button && event.button !== 0) return;
      if (event.target?.closest?.('.sand-message-hover-actions button, .sand-message-hover-actions__button')) {
        maybeArmHoverMenuContext(event.target);
        return;
      }
      const row = findRow(event.target);
      if (!row || !activeAgent()) return;
      const startX = event.clientX || 0;
      const startY = event.clientY || 0;
      const rowInfo = extractRowInfo(row);
      pressState = { startX, startY };
      pressTimer = win.setTimeout(() => {
        pressTimer = null;
        suppressClickUntil = Date.now() + 450;
        triggerContextMenuOrFallback(startX, startY, row, rowInfo);
      }, LONG_PRESS_MS);
    };

    const onPointerMove = event => {
      if (!pressState) return;
      const dx = Math.abs((event.clientX || 0) - pressState.startX);
      const dy = Math.abs((event.clientY || 0) - pressState.startY);
      if (dx > MOVE_SLOP_PX || dy > MOVE_SLOP_PX) clearPressTimer();
    };

    const onPointerEnd = () => clearPressTimer();

    const onClickCapture = event => {
      maybeArmHoverMenuContext(event.target);
      if (Date.now() < suppressClickUntil) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (!selecting) return;
      if (event.target?.closest?.(`[${BAR_ATTR}], [${CONFIRM_ATTR}], [${MENU_ATTR}]`)) return;
      const row = findRow(event.target);
      if (!row) return;
      event.preventDefault();
      event.stopPropagation();
      const info = extractRowInfo(row);
      const resolved = resolveMessageIdFromRow(info, loadedMessages);
      const id = safeStr(row.getAttribute(ROW_KEY_ATTR)) || resolved?.id || info.rowKey;
      if (!id) return;
      if (selectedIds.has(id)) selectedIds.delete(id);
      else selectedIds.add(id);
      updateBar();
      syncTranscriptCheckboxes();
    };

    const onKeyDown = event => {
      if (event.key === 'Escape') {
        if (handleBack()) {
          event.preventDefault();
          event.stopPropagation();
        }
      }
    };

    const handleBack = () => {
      if (confirmEl) { closeConfirm(); return true; }
      if (menuEl) { closeMenu(); return true; }
      if (selecting) { exitMultiSelect(); return true; }
      return false;
    };

    doc.addEventListener('contextmenu', onContextMenu, true);
    doc.addEventListener('pointerdown', onPointerDown, true);
    doc.addEventListener('pointermove', onPointerMove, true);
    doc.addEventListener('pointerup', onPointerEnd, true);
    doc.addEventListener('pointercancel', onPointerEnd, true);
    doc.addEventListener('click', onClickCapture, true);
    doc.addEventListener('keydown', onKeyDown, true);

    let observer = null;
    if (typeof win.MutationObserver === 'function' && doc.body) {
      observer = new win.MutationObserver(() => {
        injectIntoOfficialMenus();
        if (!selecting) return;
        const nowAgent = activeAgent();
        if (selectingAgentId && nowAgent && nowAgent !== selectingAgentId) {
          exitMultiSelect();
          return;
        }
        scheduleSync();
      });
      observer.observe(doc.body, { childList: true, subtree: true });
    }

    win.__rokbotMessageDeleteBack = handleBack;

    return {
      handleBack,
      isSelecting: () => selecting,
      exitMultiSelect,
      destroy: () => {
        clearPressTimer();
        if (fallbackMenuTimer) {
          win.clearTimeout(fallbackMenuTimer);
          fallbackMenuTimer = null;
        }
        closeMenu();
        closeConfirm();
        exitMultiSelect();
        observer?.disconnect();
        doc.removeEventListener('contextmenu', onContextMenu, true);
        doc.removeEventListener('pointerdown', onPointerDown, true);
        doc.removeEventListener('pointermove', onPointerMove, true);
        doc.removeEventListener('pointerup', onPointerEnd, true);
        doc.removeEventListener('pointercancel', onPointerEnd, true);
        doc.removeEventListener('click', onClickCapture, true);
        doc.removeEventListener('keydown', onKeyDown, true);
      },
    };
  }

  return {
    safeStr,
    normalizeText,
    normalizeMessages,
    matchMessageEntry,
    resolveMessageIdFromRow,
    formatDeleteConfirmText,
    installMessageDelete,
  };
});
