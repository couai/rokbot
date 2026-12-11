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

  const ICON_TRASH = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" '
    + 'stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
    + '<polyline points="3 6 5 6 21 6"/>'
    + '<path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/>'
    + '<path d="M10 11v6M14 11v6"/>'
    + '<path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/>'
    + '</svg>';

  const ICON_SELECT = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" '
    + 'stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
    + '<rect x="3" y="3" width="18" height="18" rx="4"/>'
    + '<path d="M8 12.5l2.7 2.7L16.5 9"/>'
    + '</svg>';

  const ICON_CHECK = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" '
    + 'stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
    + '<path d="M5 12.5l4.5 4.5L19 7"/>'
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

  function resolveMessageIdFromRow({ rowKey = '', text = '', role = '' } = {}, messages = []) {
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
  padding: 6px;
  border-radius: 14px;
  background: var(--bg-elevated, #ffffff);
  color: var(--text-primary, #141416);
  border: 1px solid var(--border-subtle, rgba(0, 0, 0, 0.1));
  box-shadow: 0 14px 36px rgba(0, 0, 0, 0.18), 0 2px 8px rgba(0, 0, 0, 0.08);
  font-family: var(--font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
  backdrop-filter: blur(18px);
}
html.dark [${MENU_ATTR}],
html[data-theme*="dark"] [${MENU_ATTR}],
.cursor-dark [${MENU_ATTR}],
[data-theme="dark"] [${MENU_ATTR}] {
  background: var(--bg-elevated, #222226);
  color: var(--text-primary, #f4f4f6);
  border-color: var(--border-subtle, rgba(255, 255, 255, 0.12));
  box-shadow: 0 18px 42px rgba(0, 0, 0, 0.48);
}
.rokbot-msg-menu__item {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 9px 12px;
  border: 0;
  border-radius: 10px;
  background: transparent;
  color: inherit;
  font-size: 13.5px;
  font-weight: 500;
  text-align: left;
  cursor: pointer;
}
.rokbot-msg-menu__item:hover {
  background: var(--bg-hover, rgba(128, 128, 140, 0.12));
}
.rokbot-msg-menu__item--danger {
  color: #dc2626;
}
html.dark .rokbot-msg-menu__item--danger,
html[data-theme*="dark"] .rokbot-msg-menu__item--danger,
.cursor-dark .rokbot-msg-menu__item--danger,
[data-theme="dark"] .rokbot-msg-menu__item--danger {
  color: #f87171;
}
.rokbot-msg-confirm__backdrop {
  position: fixed;
  inset: 0;
  z-index: 2147483050;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
  background: rgba(0, 0, 0, 0.44);
  backdrop-filter: blur(4px);
}
.rokbot-msg-confirm__dialog {
  width: min(380px, 100%);
  padding: 20px;
  border-radius: 18px;
  background: var(--bg-elevated, #ffffff);
  color: var(--text-primary, #141416);
  border: 1px solid var(--border-subtle, rgba(0, 0, 0, 0.1));
  box-shadow: 0 22px 48px rgba(0, 0, 0, 0.24);
  font-family: var(--font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
}
html.dark .rokbot-msg-confirm__dialog,
html[data-theme*="dark"] .rokbot-msg-confirm__dialog,
.cursor-dark .rokbot-msg-confirm__dialog,
[data-theme="dark"] .rokbot-msg-confirm__dialog {
  background: var(--bg-elevated, #202024);
  color: var(--text-primary, #f4f4f6);
  border-color: var(--border-subtle, rgba(255, 255, 255, 0.12));
}
.rokbot-msg-confirm__title {
  margin: 0 0 8px;
  font-size: 16px;
  font-weight: 650;
  line-height: 1.35;
}
.rokbot-msg-confirm__body {
  margin: 0 0 18px;
  font-size: 13.5px;
  line-height: 1.5;
  opacity: 0.78;
  word-break: break-word;
}
.rokbot-msg-confirm__actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}
.rokbot-msg-btn {
  border: 1px solid var(--border-subtle, rgba(128, 128, 140, 0.24));
  border-radius: 999px;
  padding: 7px 16px;
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  background: var(--bg-secondary, rgba(128, 128, 140, 0.12));
  color: inherit;
}
.rokbot-msg-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.rokbot-msg-btn--danger {
  border-color: transparent;
  background: #dc2626;
  color: #ffffff;
}
.rokbot-msg-selecting [${ROW_KEY_ATTR}] {
  position: relative;
  padding-left: 38px !important;
  cursor: pointer;
  transition: background-color 120ms ease;
}
.rokbot-msg-row--selected {
  background: rgba(220, 38, 38, 0.08) !important;
  border-radius: 12px;
}
[${CHECK_ATTR}] {
  position: absolute;
  left: 8px;
  top: 50%;
  transform: translateY(-50%);
  width: 22px;
  height: 22px;
  border-radius: 999px;
  border: 1.6px solid rgba(128, 128, 140, 0.55);
  background: var(--bg-elevated, #ffffff);
  color: transparent;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  pointer-events: none;
  z-index: 4;
}
html.dark [${CHECK_ATTR}],
html[data-theme*="dark"] [${CHECK_ATTR}],
.cursor-dark [${CHECK_ATTR}],
[data-theme="dark"] [${CHECK_ATTR}] {
  background: var(--bg-elevated, #242428);
}
.rokbot-msg-row--selected [${CHECK_ATTR}] {
  border-color: #dc2626;
  background: #dc2626;
  color: #ffffff;
}
.rokbot-msg-select-bar {
  position: fixed;
  left: 50%;
  bottom: max(16px, env(safe-area-inset-bottom, 16px));
  transform: translateX(-50%);
  z-index: 2147482950;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 14px;
  border-radius: 999px;
  background: var(--bg-elevated, #ffffff);
  color: var(--text-primary, #141416);
  border: 1px solid var(--border-subtle, rgba(0, 0, 0, 0.12));
  box-shadow: 0 14px 36px rgba(0, 0, 0, 0.22);
  font-family: var(--font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
  max-width: calc(100vw - 24px);
}
html.dark .rokbot-msg-select-bar,
html[data-theme*="dark"] .rokbot-msg-select-bar,
.cursor-dark .rokbot-msg-select-bar,
[data-theme="dark"] .rokbot-msg-select-bar {
  background: var(--bg-elevated, #222226);
  color: var(--text-primary, #f4f4f6);
  border-color: var(--border-subtle, rgba(255, 255, 255, 0.14));
}
.rokbot-msg-select-bar__count {
  font-size: 13px;
  font-weight: 600;
  white-space: nowrap;
  padding: 0 4px;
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
      if (!rowEl) return { rowKey: '', role: '', text: '' };
      const keyHolder = rowEl.hasAttribute?.('data-row-key') ? rowEl : rowEl.querySelector?.('[data-row-key]');
      const rowKey = safeStr(keyHolder?.getAttribute?.('data-row-key') || rowEl.dataset?.rowKey);
      const roleEl = rowEl.hasAttribute?.('data-role') ? rowEl : rowEl.querySelector?.('[data-role]');
      const role = safeStr(roleEl?.getAttribute?.('data-role') || roleEl?.dataset?.role);
      const text = safeStr(rowEl.innerText || rowEl.textContent);
      return { rowKey, role, text };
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

    const openMenuAt = (x, y, rowInfo) => {
      if (!activeAgent()) return;
      closeMenu();
      const menu = doc.createElement('div');
      menu.setAttribute(MENU_ATTR, '1');
      menu.className = 'rokbot-msg-menu';
      menu.setAttribute('role', 'menu');

      const singleItem = doc.createElement('button');
      singleItem.type = 'button';
      singleItem.className = 'rokbot-msg-menu__item rokbot-msg-menu__item--danger';
      singleItem.dataset.action = 'single';
      singleItem.innerHTML = `${ICON_TRASH}<span>${t('删除消息', 'Delete message')}</span>`;
      singleItem.addEventListener('click', () => {
        closeMenu();
        void runSingleDelete(rowInfo);
      });

      const multiItem = doc.createElement('button');
      multiItem.type = 'button';
      multiItem.className = 'rokbot-msg-menu__item';
      multiItem.dataset.action = 'multi';
      multiItem.innerHTML = `${ICON_SELECT}<span>${t('多选删除', 'Select to delete')}</span>`;
      multiItem.addEventListener('click', () => {
        closeMenu();
        void enterMultiSelect(rowInfo);
      });

      menu.append(singleItem, multiItem);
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

    const onContextMenu = event => {
      if (selecting) return;
      const row = findRow(event.target);
      if (!row || !activeAgent()) return;
      event.preventDefault();
      event.stopPropagation();
      openMenuAt(event.clientX || 24, event.clientY || 24, extractRowInfo(row));
    };

    const onPointerDown = event => {
      if (menuEl && !menuEl.contains(event.target)) closeMenu();
      clearPressTimer();
      if (selecting) return;
      if (event.button && event.button !== 0) return;
      const row = findRow(event.target);
      if (!row || !activeAgent()) return;
      const startX = event.clientX || 0;
      const startY = event.clientY || 0;
      const rowInfo = extractRowInfo(row);
      pressState = { startX, startY };
      pressTimer = win.setTimeout(() => {
        pressTimer = null;
        suppressClickUntil = Date.now() + 450;
        openMenuAt(startX, startY, rowInfo);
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
