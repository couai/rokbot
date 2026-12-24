// Instant no-FOUC theme engine (auto / light / dark)
(function () {
  'use strict';
  var KEY = 'rokbot-site-theme';
  var root = document.documentElement;
  var mq = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;

  function resolve(pref) {
    if (pref === 'light' || pref === 'dark') return pref;
    return mq && mq.matches ? 'dark' : 'light';
  }

  function apply(pref) {
    var mode = pref === 'light' || pref === 'dark' ? pref : 'auto';
    var effective = resolve(mode);
    root.dataset.themePref = mode;
    root.dataset.theme = effective;
    root.style.colorScheme = effective;
    var btns = document.querySelectorAll('[data-theme-toggle]');
    for (var i = 0; i < btns.length; i++) {
      btns[i].setAttribute('data-mode', mode);
      btns[i].setAttribute('aria-label', 'Theme: ' + mode);
    }
    try {
      window.dispatchEvent(
        new CustomEvent('rokbot-site-theme-change', { detail: { mode: mode, effective: effective } })
      );
    } catch (e) {}
  }

  var stored = 'auto';
  try { stored = localStorage.getItem(KEY) || 'auto'; } catch (e) {}
  apply(stored);

  if (mq && mq.addEventListener) {
    mq.addEventListener('change', function () {
      if ((root.dataset.themePref || 'auto') === 'auto') apply('auto');
    });
  }

  window.RokBotTheme = {
    get: function () { return root.dataset.themePref || 'auto'; },
    set: function (next) {
      try { localStorage.setItem(KEY, next); } catch (e) {}
      apply(next);
    },
    cycle: function () {
      var cur = root.dataset.themePref || 'auto';
      var next = cur === 'auto' ? 'dark' : cur === 'dark' ? 'light' : 'auto';
      this.set(next);
      return next;
    }
  };

  document.addEventListener('DOMContentLoaded', function () {
    apply(window.RokBotTheme.get());
    var btns = document.querySelectorAll('[data-theme-toggle]');
    for (var i = 0; i < btns.length; i++) {
      btns[i].addEventListener('click', function () { window.RokBotTheme.cycle(); });
    }
  });
})();
