/**
 * Safe DOM-only Worktree Terminal Panel with ANSI SGR color rendering,
 * live SSE chunk streaming, presets, Stop (Ctrl+C), and ↑/↓ history navigation.
 */

const ANSI_FG_DARK = {
  30: '#52525b',
  31: '#f87171',
  32: '#4ade80',
  33: '#facc15',
  34: '#60a5fa',
  35: '#c084fc',
  36: '#22d3ee',
  37: '#e4e4e7',
  90: '#71717a',
  91: '#fca5a5',
  92: '#86efac',
  93: '#fde047',
  94: '#93c5fd',
  95: '#d8b4fe',
  96: '#67e8f9',
  97: '#ffffff',
};

const ANSI_FG_LIGHT = {
  30: '#18181b',
  31: '#b91c1c',
  32: '#15803d',
  33: '#a16207',
  34: '#1d4ed8',
  35: '#7e22ce',
  36: '#0e7490',
  37: '#52525b',
  90: '#71717a',
  91: '#dc2626',
  92: '#16a34a',
  93: '#ca8a04',
  94: '#2563eb',
  95: '#9333ea',
  96: '#0891b2',
  97: '#09090b',
};

const ANSI_BG_DARK = {
  40: 'rgba(24,24,27,0.7)',
  41: 'rgba(239,68,68,0.22)',
  42: 'rgba(34,197,94,0.22)',
  43: 'rgba(234,179,8,0.22)',
  44: 'rgba(59,130,246,0.22)',
  45: 'rgba(168,85,247,0.22)',
  46: 'rgba(6,182,212,0.22)',
  47: 'rgba(244,244,245,0.18)',
};

const ANSI_BG_LIGHT = {
  40: 'rgba(24,24,27,0.08)',
  41: 'rgba(220,38,38,0.12)',
  42: 'rgba(22,163,74,0.12)',
  43: 'rgba(202,138,4,0.14)',
  44: 'rgba(37,99,235,0.12)',
  45: 'rgba(147,51,234,0.12)',
  46: 'rgba(8,145,178,0.12)',
  47: 'rgba(228,228,231,0.55)',
};

function createSpinnerSvg() {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', '13');
  svg.setAttribute('height', '13');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.6');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('class', 'orca-spin');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', 'M13.5 8a5.5 5.5 0 1 1-1.6-3.9');
  svg.appendChild(path);
  return svg;
}

const QUICK_COMMANDS = ['git status', 'git diff --stat', 'git log -5 --oneline', 'npm test'];

/**
 * Append ANSI-styled text into `parent` safely via DOM nodes only.
 */
export function appendAnsiText(parent, rawText) {
  const isDark = typeof document !== 'undefined' && document.documentElement?.dataset?.theme === 'dark';
  const fgMap = isDark ? ANSI_FG_DARK : ANSI_FG_LIGHT;
  const bgMap = isDark ? ANSI_BG_DARK : ANSI_BG_LIGHT;
  const input = String(rawText ?? '');
  // Strip OSC / non-SGR escape sequences cleanly while keeping SGR (\x1b[...m)
  const cleaned = input.replace(/\x1b\][^\x07]*\x07/g, '').replace(/\r\n/g, '\n');
  const sgrRe = /\x1b\[([0-9;]*)m/g;
  let lastIndex = 0;
  let match;
  let style = { fg: null, bg: null, bold: false, dim: false, italic: false, underline: false };

  const emitChunk = chunk => {
    if (!chunk) return;
    if (!style.fg && !style.bg && !style.bold && !style.dim && !style.italic && !style.underline) {
      parent.appendChild(document.createTextNode(chunk));
      return;
    }
    const span = document.createElement('span');
    if (style.fg) span.style.color = style.fg;
    if (style.bg) span.style.backgroundColor = style.bg;
    if (style.bold) span.style.fontWeight = '600';
    if (style.dim) span.style.opacity = '0.72';
    if (style.italic) span.style.fontStyle = 'italic';
    if (style.underline) span.style.textDecoration = 'underline';
    span.textContent = chunk;
    parent.appendChild(span);
  };

  while ((match = sgrRe.exec(cleaned)) !== null) {
    if (match.index > lastIndex) {
      emitChunk(cleaned.slice(lastIndex, match.index));
    }
    const codes = (match[1] || '0').split(';').map(n => Number.parseInt(n || '0', 10));
    for (const c of codes) {
      if (c === 0) {
        style = { fg: null, bg: null, bold: false, dim: false, italic: false, underline: false };
      } else if (c === 1) style.bold = true;
      else if (c === 2) style.dim = true;
      else if (c === 3) style.italic = true;
      else if (c === 4) style.underline = true;
      else if (c === 22) { style.bold = false; style.dim = false; }
      else if (c === 23) style.italic = false;
      else if (c === 24) style.underline = false;
      else if (c === 39) style.fg = null;
      else if (c === 49) style.bg = null;
      else if (fgMap[c]) style.fg = fgMap[c];
      else if (bgMap[c]) style.bg = bgMap[c];
    }
    lastIndex = sgrRe.lastIndex;
  }
  if (lastIndex < cleaned.length) {
    emitChunk(cleaned.slice(lastIndex));
  }
}

const TERMINAL_MOUNTS = new WeakMap();

function renderConsoleEntries(consoleEl, { session, entries, t }) {
  consoleEl.replaceChildren();
  if (entries.length === 0) {
    const hint = document.createElement('div');
    hint.className = 'orca-term-welcome';
    hint.textContent = `${t('termWelcome')}: ${session.cwd}`;
    consoleEl.appendChild(hint);
  } else {
    for (const item of entries) {
      if (item.kind === 'command') {
        const cmdLine = document.createElement('div');
        cmdLine.className = 'orca-term-cmd-line';
        const prompt = document.createElement('span');
        prompt.className = 'orca-term-prompt';
        prompt.textContent = '$';
        const cmdText = document.createElement('span');
        cmdText.textContent = item.text || '';
        cmdLine.append(prompt, cmdText);
        consoleEl.appendChild(cmdLine);
      } else if (item.kind === 'meta') {
        const metaLine = document.createElement('div');
        metaLine.className = `orca-term-meta${item.code && item.code !== 0 ? ' is-error' : ''}`;
        metaLine.textContent = item.text || '';
        consoleEl.appendChild(metaLine);
      } else {
        const chunkEl = document.createElement('div');
        chunkEl.className = `orca-term-chunk${item.kind === 'stderr' ? ' is-stderr' : ''}`;
        appendAnsiText(chunkEl, item.text || '');
        consoleEl.appendChild(chunkEl);
      }
    }
  }
  requestAnimationFrame(() => {
    consoleEl.scrollTop = consoleEl.scrollHeight;
  });
}

export function renderTerminalPanel(container, ctx) {
  const {
    session,
    termState,
    draft,
    t,
    onUpdateDraft,
    onExec,
    onKill,
    onClear,
  } = ctx;

  if (!session) {
    TERMINAL_MOUNTS.delete(container);
    container.replaceChildren();
    const empty = document.createElement('div');
    empty.className = 'orca-panel-empty';
    empty.textContent = t('terminalEmpty');
    container.appendChild(empty);
    return;
  }

  const running = Boolean(termState?.running);
  const entries = Array.isArray(termState?.entries) ? termState.entries : [];
  const history = Array.isArray(termState?.history) ? termState.history : [];
  const entrySig = `${entries.length}:${entries[entries.length - 1]?.kind || ''}:${entries[entries.length - 1]?.text?.length || 0}`;

  const existing = TERMINAL_MOUNTS.get(container);
  if (existing && existing.sessionId === session.id && container.contains(existing.form)) {
    existing.callbacks = { onUpdateDraft, onExec, onKill, onClear };
    existing.history = history;
    existing.running = running;

    for (const btn of existing.presetBtns) btn.disabled = running;
    existing.btnStop.hidden = !running;
    existing.btnStop.textContent = t('termStop');
    existing.btnClear.textContent = t('clear');
    existing.sigil.replaceChildren();
    if (running) existing.sigil.appendChild(createSpinnerSvg());
    else existing.sigil.textContent = '$';
    existing.input.placeholder = t('termPlaceholder');
    if (document.activeElement !== existing.input && existing.input.value !== (draft || '')) {
      existing.input.value = draft || '';
    }
    existing.btnRun.disabled = running;
    existing.btnRun.textContent = t('termRun');

    if (existing.entrySig !== entrySig || existing.cwd !== session.cwd) {
      existing.entrySig = entrySig;
      existing.cwd = session.cwd;
      renderConsoleEntries(existing.consoleEl, { session, entries, t });
    }
    return;
  }

  container.replaceChildren();

  const mount = {
    sessionId: session.id,
    cwd: session.cwd,
    entrySig,
    running,
    history,
    callbacks: { onUpdateDraft, onExec, onKill, onClear },
    presetBtns: [],
    btnStop: null,
    btnClear: null,
    consoleEl: null,
    form: null,
    sigil: null,
    input: null,
    btnRun: null,
  };

  // 1. Toolbar
  const toolbar = document.createElement('div');
  toolbar.className = 'orca-term-toolbar';

  const left = document.createElement('div');
  left.className = 'orca-term-presets';
  for (const preset of QUICK_COMMANDS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'orca-chip-btn mono';
    btn.textContent = preset;
    btn.disabled = running;
    btn.addEventListener('click', () => mount.callbacks.onExec(preset));
    mount.presetBtns.push(btn);
    left.appendChild(btn);
  }

  const right = document.createElement('div');
  right.className = 'orca-diff-tool-group';
  const btnStop = document.createElement('button');
  btnStop.type = 'button';
  btnStop.className = 'orca-btn orca-btn-danger-soft orca-btn-xs';
  btnStop.textContent = t('termStop');
  btnStop.hidden = !running;
  btnStop.addEventListener('click', () => mount.callbacks.onKill());
  mount.btnStop = btnStop;
  right.appendChild(btnStop);

  const btnClear = document.createElement('button');
  btnClear.type = 'button';
  btnClear.className = 'orca-btn orca-btn-ghost orca-btn-xs';
  btnClear.textContent = t('clear');
  btnClear.addEventListener('click', () => mount.callbacks.onClear());
  mount.btnClear = btnClear;
  right.appendChild(btnClear);

  toolbar.append(left, right);
  container.appendChild(toolbar);

  // 2. Output Console
  const consoleEl = document.createElement('div');
  consoleEl.className = 'orca-term-console mono';
  mount.consoleEl = consoleEl;
  renderConsoleEntries(consoleEl, { session, entries, t });
  container.appendChild(consoleEl);

  // 3. Command Prompt Input (kept mounted across updates so Android IME never dismisses)
  const form = document.createElement('form');
  form.className = 'orca-term-input-row';
  mount.form = form;

  const sigil = document.createElement('span');
  sigil.className = 'orca-term-prompt mono';
  if (running) sigil.appendChild(createSpinnerSvg());
  else sigil.textContent = '$';
  mount.sigil = sigil;

  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'orca-term-input mono';
  input.placeholder = t('termPlaceholder');
  input.value = draft || '';
  input.autocomplete = 'off';
  input.setAttribute('autocapitalize', 'off');
  input.setAttribute('autocorrect', 'off');
  input.setAttribute('enterkeyhint', 'send');
  input.spellcheck = false;
  mount.input = input;

  let historyIdx = history.length;
  input.addEventListener('input', () => {
    historyIdx = mount.history.length;
    mount.callbacks.onUpdateDraft(input.value);
  });
  input.addEventListener('keydown', e => {
    const h = mount.history;
    if (e.key === 'ArrowUp' && h.length > 0) {
      e.preventDefault();
      historyIdx = Math.max(0, historyIdx - 1);
      input.value = h[historyIdx] || '';
      mount.callbacks.onUpdateDraft(input.value);
    } else if (e.key === 'ArrowDown' && h.length > 0) {
      e.preventDefault();
      historyIdx = Math.min(h.length, historyIdx + 1);
      input.value = historyIdx >= h.length ? '' : (h[historyIdx] || '');
      mount.callbacks.onUpdateDraft(input.value);
    } else if (e.ctrlKey && e.key.toLowerCase() === 'c' && mount.running) {
      e.preventDefault();
      mount.callbacks.onKill();
    }
  });

  const btnRun = document.createElement('button');
  btnRun.type = 'submit';
  btnRun.className = 'orca-btn orca-btn-primary orca-btn-xs';
  btnRun.textContent = t('termRun');
  btnRun.disabled = running;
  mount.btnRun = btnRun;

  form.addEventListener('submit', e => {
    e.preventDefault();
    const cmd = input.value.trim();
    if (!cmd || mount.running) return;
    mount.callbacks.onUpdateDraft('');
    input.value = '';
    mount.callbacks.onExec(cmd);
  });

  form.append(sigil, input, btnRun);
  container.appendChild(form);
  TERMINAL_MOUNTS.set(container, mount);
}
