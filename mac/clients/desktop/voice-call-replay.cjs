// Attaches click-to-replay audio buttons to saved voice-call transcript turns inside
// [data-voice-call-receipt] cards. Uses cached WAV recordings on the Host when available
// and transparently falls back to TTS re-synthesis for assistant replies when expired.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  if (root && typeof root === 'object') root.RokBotVoiceCallReplay = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const MARK = 'data-rokbot-voice-replay';
  const BTN_CLASS = 'rokbot-voice-replay-btn';
  const STYLE_ID = 'rokbot-voice-replay-style';
  const RECEIPT_SELECTOR = '[data-voice-call-receipt]';
  const TURN_SELECTOR = '[data-voice-call-receipt] [data-nest="card"][data-speaker]';
  const AGENT_ID_RE = /^[A-Za-z0-9_-]{1,256}$/;

  const isZh = locale => /^zh\b/i.test(String(locale || ''));
  const t = (locale, zh, en) => (isZh(locale) ? zh : en);

  const PLAY_SVG = '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path fill="currentColor" d="M4.5 3.1a.6.6 0 0 1 .9-.52l7.2 4.4a.6.6 0 0 1 0 1.04l-7.2 4.4A.6.6 0 0 1 4.5 11.9V3.1z"/></svg>';
  const STOP_SVG = '<svg viewBox="0 0 16 16" width="11" height="11" aria-hidden="true"><rect x="3.5" y="3.5" width="9" height="9" rx="1.5" fill="currentColor"/></svg>';
  const WAIT_SVG = '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><circle cx="8" cy="8" r="5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-dasharray="18 10"/></svg>';

  const CSS = `
[${MARK}] {
  display: inline-flex;
  align-items: flex-start;
  gap: 6px;
}
.${BTN_CLASS} {
  flex: 0 0 auto;
  width: 22px;
  height: 22px;
  margin-top: 1px;
  padding: 0;
  border-radius: 999px;
  border: 1px solid rgba(128, 128, 128, 0.28);
  background: transparent;
  color: inherit;
  opacity: 0.72;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  transition: opacity 0.14s ease, background-color 0.14s ease, border-color 0.14s ease, transform 0.12s ease;
}
.${BTN_CLASS}:hover {
  opacity: 1;
  background: rgba(128, 128, 128, 0.14);
}
.${BTN_CLASS}.is-playing {
  opacity: 1;
  border-color: rgba(16, 163, 127, 0.7);
  background: rgba(16, 163, 127, 0.14);
  color: rgb(16, 163, 127);
}
.${BTN_CLASS}.is-loading {
  opacity: 0.9;
  cursor: progress;
}
.${BTN_CLASS}.is-loading svg {
  animation: rokbot-voice-replay-spin 0.9s linear infinite;
}
.${BTN_CLASS}.is-error {
  opacity: 1;
  border-color: rgba(220, 68, 70, 0.65);
  color: rgb(220, 68, 70);
}
@keyframes rokbot-voice-replay-spin {
  to { transform: rotate(360deg); }
}
`;

  function ensureStyle(doc) {
    if (!doc?.head || doc.getElementById(STYLE_ID)) return;
    const style = doc.createElement('style');
    style.id = STYLE_ID;
    style.textContent = CSS;
    doc.head.appendChild(style);
  }

  function resolveAgentId(doc, turnEl, getViewingAgentId) {
    const ancestor = turnEl?.closest?.('[data-agent-id]')?.getAttribute?.('data-agent-id');
    if (ancestor && AGENT_ID_RE.test(ancestor)) return ancestor;
    const tracked = typeof getViewingAgentId === 'function' ? getViewingAgentId() : '';
    if (typeof tracked === 'string' && AGENT_ID_RE.test(tracked)) return tracked;
    const selected = doc.querySelector?.('.sand-agents-sidebar .sand-agent-item[aria-current="page"]');
    const fromSelected = selected?.dataset?.agentId || selected?.getAttribute?.('data-agent-id');
    if (fromSelected && AGENT_ID_RE.test(fromSelected)) return fromSelected;
    for (const el of doc.querySelectorAll?.('[data-agent-id]') || []) {
      const value = el.getAttribute?.('data-agent-id');
      if (value && AGENT_ID_RE.test(value) && !el.closest?.('.sand-agents-sidebar [role="menu"]')) return value;
    }
    return '';
  }

  function extractTurnText(turnEl) {
    const dirAuto = turnEl.querySelector?.('[dir="auto"]');
    const raw = dirAuto ? dirAuto.textContent : turnEl.textContent;
    return String(raw || '').trim();
  }

  function base64ToBlobUrl(win, base64, mimeType) {
    const decode = win?.atob || globalThis.atob;
    const BlobCtor = win?.Blob || globalThis.Blob;
    const UrlApi = win?.URL || globalThis.URL;
    if (typeof decode !== 'function' || !BlobCtor || typeof UrlApi?.createObjectURL !== 'function') {
      throw new Error('Audio playback is unavailable in this environment');
    }
    const binary = decode(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return UrlApi.createObjectURL(new BlobCtor([bytes], { type: mimeType || 'audio/wav' }));
  }

  function installVoiceCallReplay({ document: doc, window: win = globalThis, locale = '', getViewingAgentId = null, replay } = {}) {
    if (!doc || typeof replay !== 'function') return null;
    let currentLocale = locale;
    let active = null; // { btn, audio, objectUrl, seq }
    let requestSeq = 0;
    let scheduledScan = false;
    let disposed = false;

    ensureStyle(doc);

    const stopActive = () => {
      if (!active) return;
      const { btn, audio, objectUrl } = active;
      active = null;
      try { audio?.pause?.(); } catch {}
      if (objectUrl) {
        try { (win?.URL || globalThis.URL)?.revokeObjectURL?.(objectUrl); } catch {}
      }
      if (btn) {
        btn.classList.remove('is-playing', 'is-loading');
        btn.disabled = false;
        btn.innerHTML = PLAY_SVG;
        const label = t(currentLocale, '播放语音', 'Play audio');
        btn.title = label;
        btn.setAttribute('aria-label', label);
      }
    };

    const setErrorState = (btn, message) => {
      if (!btn) return;
      btn.classList.remove('is-playing', 'is-loading');
      btn.classList.add('is-error');
      btn.disabled = false;
      btn.innerHTML = PLAY_SVG;
      const label = message || t(currentLocale, '音频缓存已过期', 'Audio cache expired');
      btn.title = label;
      btn.setAttribute('aria-label', label);
      setTimeout(() => {
        if (disposed || !btn.isConnected) return;
        btn.classList.remove('is-error');
        const resetLabel = t(currentLocale, '播放语音', 'Play audio');
        btn.title = resetLabel;
        btn.setAttribute('aria-label', resetLabel);
      }, 3000);
    };

    const handleClick = async (btn, turnEl) => {
      if (disposed) return;
      if (active && active.btn === btn) {
        stopActive();
        return;
      }
      const speaker = turnEl.getAttribute?.('data-speaker');
      if (speaker !== 'assistant' && speaker !== 'user') return;
      const text = extractTurnText(turnEl);
      if (!text) return;
      const agentId = resolveAgentId(doc, turnEl, getViewingAgentId);
      if (!agentId) {
        setErrorState(btn, t(currentLocale, '未找到当前 Bot', 'Current Bot not found'));
        return;
      }

      stopActive();
      const seq = ++requestSeq;
      active = { btn, audio: null, objectUrl: null, seq };
      btn.classList.remove('is-error');
      btn.classList.add('is-loading');
      btn.disabled = true;
      btn.innerHTML = WAIT_SVG;
      const loadingLabel = t(currentLocale, '正在加载语音…', 'Loading audio…');
      btn.title = loadingLabel;
      btn.setAttribute('aria-label', loadingLabel);

      try {
        const res = await replay({ agentId, speaker, text });
        if (disposed || !active || active.seq !== seq) return;
        if (!res || typeof res.audioBase64 !== 'string' || !res.audioBase64) {
          throw new Error(res?.error || t(currentLocale, '音频缓存已过期', 'Audio unavailable'));
        }
        const objectUrl = base64ToBlobUrl(win, res.audioBase64, res.mimeType || 'audio/wav');
        const AudioCtor = win?.Audio || globalThis.Audio;
        if (typeof AudioCtor !== 'function') {
          try { (win?.URL || globalThis.URL)?.revokeObjectURL?.(objectUrl); } catch {}
          throw new Error('Audio element unavailable');
        }
        const audio = new AudioCtor(objectUrl);
        active = { btn, audio, objectUrl, seq };
        btn.classList.remove('is-loading');
        btn.classList.add('is-playing');
        btn.disabled = false;
        btn.innerHTML = STOP_SVG;
        const stopLabel = t(currentLocale, '停止播放', 'Stop audio');
        btn.title = stopLabel;
        btn.setAttribute('aria-label', stopLabel);

        const cleanup = () => {
          if (active && active.seq === seq) stopActive();
        };
        audio.addEventListener?.('ended', cleanup, { once: true });
        audio.addEventListener?.('error', () => {
          if (active && active.seq === seq) {
            stopActive();
            setErrorState(btn, t(currentLocale, '播放失败', 'Playback failed'));
          }
        }, { once: true });
        await audio.play?.();
      } catch (err) {
        if (active && active.seq === seq) {
          stopActive();
          setErrorState(btn, err?.message);
        }
      }
    };

    const decorateTurn = (turnEl) => {
      if (!turnEl || turnEl.getAttribute?.(MARK)) return;
      const speaker = turnEl.getAttribute?.('data-speaker');
      if (speaker !== 'assistant' && speaker !== 'user') return;
      const text = extractTurnText(turnEl);
      if (!text) return;

      turnEl.setAttribute(MARK, '1');
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = BTN_CLASS;
      const label = t(currentLocale, '播放语音', 'Play audio');
      btn.title = label;
      btn.setAttribute('aria-label', label);
      btn.setAttribute('data-speaker', speaker);
      btn.innerHTML = PLAY_SVG;
      btn.addEventListener('click', (event) => {
        event.stopPropagation?.();
        void handleClick(btn, turnEl);
      });
      turnEl.appendChild(btn);
    };

    const scan = () => {
      scheduledScan = false;
      if (disposed || typeof doc.querySelectorAll !== 'function') return;
      for (const turnEl of doc.querySelectorAll(TURN_SELECTOR)) {
        decorateTurn(turnEl);
      }
    };

    const scheduleScan = () => {
      if (scheduledScan || disposed) return;
      scheduledScan = true;
      const raf = win?.requestAnimationFrame || globalThis.requestAnimationFrame;
      if (typeof raf === 'function') raf(scan);
      else setTimeout(scan, 16);
    };

    scan();
    let observer = null;
    const ObserverCtor = win?.MutationObserver || globalThis.MutationObserver;
    const rootNode = doc.body || doc.documentElement;
    if (typeof ObserverCtor === 'function' && rootNode) {
      observer = new ObserverCtor((mutations) => {
        for (const m of mutations) {
          if (m.type === 'childList' && m.addedNodes?.length) {
            scheduleScan();
            return;
          }
        }
      });
      observer.observe(rootNode, { childList: true, subtree: true });
    }

    return {
      scan,
      setLocale(next) {
        currentLocale = String(next || '');
        if (!typeof doc.querySelectorAll === 'function') return;
        for (const btn of doc.querySelectorAll?.(`.${BTN_CLASS}`) || []) {
          if (btn.classList?.contains?.('is-playing') || btn.classList?.contains?.('is-loading')) continue;
          const label = t(currentLocale, '播放语音', 'Play audio');
          btn.title = label;
          btn.setAttribute('aria-label', label);
        }
      },
      destroy() {
        disposed = true;
        observer?.disconnect?.();
        stopActive();
      },
    };
  }

  return {
    RECEIPT_SELECTOR,
    TURN_SELECTOR,
    installVoiceCallReplay,
  };
});
