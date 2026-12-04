// Voice call settings: the gear in the call bar (the original renderer's
// [data-voice-call-settings] tray). The original tray offers the upstream voice list, which the
// Host never speaks with (its picker is removed by the desktop recipes, windows/tools/
// desktop-recipes/spec.mjs `function dP`), so the tray opened empty. This fills it with what the
// Host honors end to end: a voice from the administrator's list (GET /local/voice/options) and a
// speaking speed. The choice is kept per Bot by the client, sent with the next call
// (/local/voice/session `voice`) and applied to the current call from its next reply
// (PUT /local/voice/preference). Shared by Desktop (macOS, Windows, Linux) and Web.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  if (root && typeof root === 'object') root.RokBotVoiceCallSettings = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const TRAY = '[data-voice-call-settings]';
  const PANEL_CLASS = 'rokbot-voice-settings';
  const MARK = 'data-rokbot-voice-settings';
  const MAX_AGENTS = 100;
  const SPEED = { min: 0.5, max: 2, step: 0.1 };
  const ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/;

  const isZh = locale => /^zh\b/i.test(String(locale || ''));
  const text = (locale, zh, en) => (isZh(locale) ? zh : en);

  /** { id: '' | candidate ID, speed: null | 0.5–2 }; anything else becomes the Host default. */
  function normalizePreference(value) {
    const id = typeof value?.id === 'string' && ID.test(value.id) ? value.id : '';
    const raw = value?.speed;
    const speed = typeof raw === 'number' && Number.isFinite(raw) && raw >= SPEED.min && raw <= SPEED.max
      ? Math.round(raw * 100) / 100 : null;
    return { id, speed };
  }

  const isDefault = preference => preference.id === '' && preference.speed === null;

  /** The stored value is { agents: { [agentId]: preference } }, most recently changed last. */
  function readPreference(store, agentId) {
    const entry = store && typeof store === 'object' && store.agents && typeof store.agents === 'object'
      && typeof agentId === 'string' && Object.hasOwn(store.agents, agentId) ? store.agents[agentId] : null;
    return normalizePreference(entry);
  }

  function writePreference(store, agentId, value) {
    const agents = {};
    if (store && typeof store === 'object' && store.agents && typeof store.agents === 'object')
      for (const [key, entry] of Object.entries(store.agents))
        if (key !== agentId && typeof key === 'string' && key.length <= 256) {
          const normalized = normalizePreference(entry);
          if (!isDefault(normalized)) agents[key] = normalized;
        }
    const preference = normalizePreference(value);
    if (typeof agentId === 'string' && agentId && agentId.length <= 256 && !isDefault(preference)) agents[agentId] = preference;
    const keys = Object.keys(agents);
    for (const key of keys.slice(0, Math.max(0, keys.length - MAX_AGENTS))) delete agents[key];
    return { agents };
  }

  /** What /local/voice/session and /local/voice/preference receive, or undefined for the default. */
  function requestVoice(preference) {
    const value = normalizePreference(preference);
    return isDefault(value) ? undefined : value;
  }

  function formatSpeed(speed) {
    return `${Number(speed).toFixed(1)}×`;
  }

  function element(document, tag, className, content) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (content !== undefined) node.textContent = content;
    return node;
  }

  /**
   * Fills each call settings tray as it appears.
   * load() -> { agentId, options: { enabled, automatic, voices: [{ id, name }], speed: { min, max, default } }, preference }
   * save(agentId, preference) -> { applied }
   */
  function installVoiceCallSettings({ document, window, locale = '', load, save }) {
    if (!document?.documentElement || typeof load !== 'function' || typeof save !== 'function') return null;
    let currentLocale = locale;
    const MutationObserverImpl = window?.MutationObserver ?? globalThis.MutationObserver;

    function render(panel, state) {
      const t = (zh, en) => text(currentLocale, zh, en);
      panel.replaceChildren();
      panel.dataset.state = state.status;
      const heading = element(document, 'div', `${PANEL_CLASS}__heading`, t('通话设置', 'Call settings'));
      panel.append(heading);
      if (state.status === 'loading') {
        panel.append(element(document, 'div', `${PANEL_CLASS}__note`, t('正在读取语音设置…', 'Loading voice settings…')));
        return;
      }
      if (state.status === 'error' || !state.agentId) {
        panel.append(element(document, 'div', `${PANEL_CLASS}__note`,
          state.status === 'error' ? t('无法读取语音设置，请稍后重试。', 'Could not load voice settings. Try again later.')
            : t('请先发起一次通话。', 'Start a call first.')));
        return;
      }
      const { options } = state;
      const preference = state.preference;
      const commit = async next => {
        const previous = state.preference;
        state.preference = normalizePreference(next);
        state.saving = true; state.message = '';
        render(panel, state);
        try {
          const result = await save(state.agentId, state.preference);
          state.message = result?.applied ? t('已应用，将从下一句回复开始生效。', 'Applied from the next reply.')
            : t('已保存，下次通话生效。', 'Saved for the next call.');
        } catch {
          state.preference = previous;
          state.message = t('保存失败，请重试。', 'Could not save. Try again.');
        }
        state.saving = false;
        if (panel.isConnected) render(panel, state);
      };

      // Voice (timbre): the administrator's list for the current provider.
      const voiceLabelId = `rokbot-voice-settings-voice-${Math.random().toString(36).slice(2, 8)}`;
      const voiceLabel = element(document, 'div', `${PANEL_CLASS}__label`, t('音色', 'Voice'));
      voiceLabel.id = voiceLabelId;
      const group = element(document, 'div', `${PANEL_CLASS}__voices`);
      group.setAttribute('role', 'radiogroup');
      group.setAttribute('aria-labelledby', voiceLabelId);
      const known = new Set(options.voices.map(voice => voice.id));
      const selected = known.has(preference.id) ? preference.id : '';
      const choices = [{ id: '', name: options.automatic ? t('自动（按 Bot 匹配）', 'Automatic (matches the Bot)') : t('默认音色', 'Default voice') },
        ...options.voices];
      for (const choice of choices) {
        const button = element(document, 'button', `${PANEL_CLASS}__voice`, choice.name);
        button.type = 'button';
        button.setAttribute('role', 'radio');
        button.setAttribute('aria-checked', String(choice.id === selected));
        button.dataset.voiceId = choice.id;
        button.disabled = state.saving;
        button.addEventListener('click', () => {
          if (choice.id !== selected) void commit({ ...state.preference, id: choice.id });
        });
        group.append(button);
      }
      panel.append(voiceLabel, group);
      if (!options.voices.length)
        panel.append(element(document, 'div', `${PANEL_CLASS}__note`,
          t('管理员尚未在管理页「语音」中添加可选音色，通话使用默认音色。', 'No voices are offered yet; an administrator can add them under Voice in the admin page.')));

      // Speaking speed.
      const min = options.speed?.min ?? SPEED.min, max = options.speed?.max ?? SPEED.max;
      const fallback = Number.isFinite(options.speed?.default) ? options.speed.default : 1;
      const speed = preference.speed ?? fallback;
      const speedRow = element(document, 'div', `${PANEL_CLASS}__speed`);
      const speedLabel = element(document, 'label', `${PANEL_CLASS}__label`, t('语速', 'Speed'));
      const value = element(document, 'span', `${PANEL_CLASS}__value`, formatSpeed(speed));
      const range = element(document, 'input', `${PANEL_CLASS}__range`);
      range.type = 'range'; range.min = String(min); range.max = String(max); range.step = String(SPEED.step);
      range.value = String(speed); range.disabled = state.saving;
      range.setAttribute('aria-label', t('语速', 'Speed'));
      range.addEventListener('input', () => { value.textContent = formatSpeed(Number(range.value)); });
      range.addEventListener('change', () => {
        const next = Math.round(Number(range.value) * 10) / 10;
        void commit({ ...state.preference, speed: Math.abs(next - fallback) < 0.001 ? null : next });
      });
      const reset = element(document, 'button', `${PANEL_CLASS}__reset`, t('默认', 'Default'));
      reset.type = 'button';
      reset.disabled = state.saving || preference.speed === null;
      reset.addEventListener('click', () => void commit({ ...state.preference, speed: null }));
      speedRow.append(speedLabel, range, value, reset);
      panel.append(speedRow);

      panel.append(element(document, 'div', `${PANEL_CLASS}__note`, state.message ||
        t('设置按 Bot 保存，通话中更改从下一句回复开始生效。', 'Saved per Bot; during a call a change applies from the next reply.')));
    }

    async function fill(tray) {
      if (tray.querySelector(`:scope > .${PANEL_CLASS}`)) return;
      tray.setAttribute(MARK, '');
      const panel = element(document, 'div', PANEL_CLASS);
      tray.append(panel);
      const state = { status: 'loading', saving: false, message: '' };
      render(panel, state);
      try {
        const loaded = await load();
        Object.assign(state, {
          status: 'ready',
          agentId: typeof loaded?.agentId === 'string' ? loaded.agentId : '',
          options: {
            automatic: loaded?.options?.automatic === true,
            speed: loaded?.options?.speed ?? null,
            voices: Array.isArray(loaded?.options?.voices)
              ? loaded.options.voices.filter(voice => typeof voice?.id === 'string' && ID.test(voice.id) && typeof voice.name === 'string')
              : [],
          },
          preference: normalizePreference(loaded?.preference),
        });
      } catch {
        state.status = 'error';
      }
      if (panel.isConnected) render(panel, state);
    }

    const scan = () => { for (const tray of document.querySelectorAll(TRAY)) void fill(tray); };
    let scheduled = false;
    const observer = MutationObserverImpl ? new MutationObserverImpl(() => {
      if (scheduled) return;
      scheduled = true;
      Promise.resolve().then(() => { scheduled = false; scan(); });
    }) : null;
    observer?.observe(document.documentElement, { childList: true, subtree: true });
    scan();
    return {
      scan,
      setLocale(next) { currentLocale = next; },
      dispose() { observer?.disconnect(); },
    };
  }

  return { installVoiceCallSettings, normalizePreference, readPreference, writePreference, requestVoice, formatSpeed,
    PANEL_CLASS, TRAY };
});
