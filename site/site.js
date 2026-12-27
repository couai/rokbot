// RokBot Official Website Interactive Engine (Zero build, zero external dependencies)
(function () {
  'use strict';

  var $ = function (s, r) { return (r || document).querySelector(s); };
  var $$ = function (s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); };
  var root = document.documentElement;
  var isEn = (root.dataset.page || '').indexOf('en') === 0;
  root.classList.add('js-ready');

  // 1. Mobile drawer
  var menuBtn = $('#mobileMenuBtn');
  var drawer = $('#mobileDrawer');
  if (menuBtn && drawer) {
    menuBtn.addEventListener('click', function () {
      var open = drawer.classList.toggle('is-open');
      menuBtn.setAttribute('aria-expanded', String(open));
    });
    $$('a', drawer).forEach(function (a) {
      a.addEventListener('click', function () {
        drawer.classList.remove('is-open');
        menuBtn.setAttribute('aria-expanded', 'false');
      });
    });
  }

  // 2. Scroll reveal
  var reveals = $$('.reveal');
  if ('IntersectionObserver' in window && reveals.length > 0) {
    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) {
        if (entry.isIntersecting) {
          entry.target.classList.add('is-visible');
          io.unobserve(entry.target);
        }
      });
    }, { threshold: 0.08 });
    reveals.forEach(function (el) { io.observe(el); });
  } else {
    reveals.forEach(function (el) { el.classList.add('is-visible'); });
  }

  // 3. Live @rokbot/web-ui Desktop + Mobile side-by-side demo
  (function initLiveDemo() {
    var stage = $('#rokbotLiveDemo');
    if (!stage) return;

    var desktopFrame = $('#demoDesktopFrame');
    var mobileFrame = $('#demoMobileFrame');
    var scenarioBtns = $$('[data-demo-scenario]');
    var viewportBtns = $$('[data-demo-viewport]');
    var mobileViewBtns = $$('[data-demo-mobile-view]');
    var resetBtn = $('#demoResetBtn');
    var detailToggleBtn = $('#demoToggleDetailBtn');
    var settingsBtn = $('#demoSettingsBtn');
    var detailOpen = false;
    var userChoseViewport = false;

    function currentEffectiveTheme() {
      return root.dataset.theme === 'dark' ? 'dark' : 'light';
    }

    function postTo(frame, msg) {
      if (!frame || !frame.contentWindow) return;
      try {
        frame.contentWindow.postMessage(msg, window.location.origin);
      } catch (e) {}
    }

    function syncTheme(effective) {
      var msg = { type: 'rokbot-demo:set-theme', theme: effective === 'dark' ? 'dark' : 'light' };
      postTo(desktopFrame, msg);
      postTo(mobileFrame, msg);
    }

    function setMobilePillActive(view) {
      mobileViewBtns.forEach(function (b) {
        b.classList.toggle('is-active', b.getAttribute('data-demo-mobile-view') === view);
      });
    }

    function setViewportMode(mode, isUser) {
      if (isUser) userChoseViewport = true;
      stage.setAttribute('data-mode', mode);
      viewportBtns.forEach(function (b) {
        b.classList.toggle('is-active', b.getAttribute('data-demo-viewport') === mode);
      });
      if (mode === 'desktop' && !detailOpen) {
        detailOpen = true;
        postTo(desktopFrame, { type: 'rokbot-demo:open-panel', panel: 'detail', open: true });
      } else if (mode === 'split' && detailOpen) {
        detailOpen = false;
        postTo(desktopFrame, { type: 'rokbot-demo:open-panel', panel: 'detail', open: false });
      }
    }

    function applyResponsiveDefault() {
      if (userChoseViewport) return;
      var w = window.innerWidth || 1280;
      if (w >= 1120) setViewportMode('split', false);
      else if (w >= 720) setViewportMode('desktop', false);
      else setViewportMode('mobile', false);
    }

    applyResponsiveDefault();
    window.addEventListener('resize', applyResponsiveDefault);

    viewportBtns.forEach(function (b) {
      b.addEventListener('click', function () {
        setViewportMode(b.getAttribute('data-demo-viewport'), true);
      });
    });

    scenarioBtns.forEach(function (btn) {
      btn.addEventListener('click', function () {
        var botId = btn.getAttribute('data-demo-scenario') || 'nova';
        var action = btn.getAttribute('data-demo-action') || '';
        var wbMode = btn.getAttribute('data-demo-mode-target') || 'chat';
        var mobileView = (action === 'routines' || action === 'multi-context') ? 'detail' : 'chat';
        scenarioBtns.forEach(function (x) {
          var on = x === btn;
          x.classList.toggle('is-active', on);
          x.setAttribute('aria-selected', String(on));
        });
        var payload = {
          type: 'rokbot-demo:select-scenario',
          bot: botId,
          action: action,
          workspaceMode: wbMode,
          mobileView: mobileView
        };
        postTo(desktopFrame, payload);
        postTo(mobileFrame, payload);
        if (wbMode !== 'workbench') setMobilePillActive(mobileView);
      });
    });

    mobileViewBtns.forEach(function (btn) {
      btn.addEventListener('click', function () {
        var view = btn.getAttribute('data-demo-mobile-view') || 'list';
        setMobilePillActive(view);
        postTo(mobileFrame, { type: 'rokbot-demo:set-mobile-view', view: view });
      });
    });

    if (detailToggleBtn) {
      detailToggleBtn.addEventListener('click', function () {
        detailOpen = !detailOpen;
        postTo(desktopFrame, { type: 'rokbot-demo:open-panel', panel: 'detail', open: detailOpen });
      });
    }

    if (settingsBtn) {
      settingsBtn.addEventListener('click', function () {
        postTo(desktopFrame, { type: 'rokbot-demo:trigger-action', action: 'settings-search' });
      });
    }

    if (resetBtn) {
      resetBtn.addEventListener('click', function () {
        postTo(desktopFrame, { type: 'rokbot-demo:reset' });
        postTo(mobileFrame, { type: 'rokbot-demo:reset' });
        scenarioBtns.forEach(function (x) {
          var on = x.getAttribute('data-demo-scenario') === 'nova' && !x.getAttribute('data-demo-action');
          x.classList.toggle('is-active', on);
          x.setAttribute('aria-selected', String(on));
        });
        setMobilePillActive('list');
      });
    }

    window.addEventListener('rokbot-site-theme-change', function (e) {
      var eff = e && e.detail && e.detail.effective ? e.detail.effective : currentEffectiveTheme();
      syncTheme(eff);
    });

    window.addEventListener('message', function (e) {
      if (e.origin !== window.location.origin || !e.data || typeof e.data !== 'object') return;
      if (e.data.type === 'rokbot-demo:ready') {
        var wrap = e.data.view === 'mobile' ? mobileFrame.parentElement : desktopFrame.parentElement;
        if (wrap) wrap.classList.add('is-loaded');
        syncTheme(currentEffectiveTheme());
      } else if (e.data.type === 'rokbot-demo:mobile-view-changed' && e.data.view) {
        setMobilePillActive(e.data.view);
      }
    });

    if (desktopFrame) {
      desktopFrame.addEventListener('load', function () {
        if (desktopFrame.parentElement) desktopFrame.parentElement.classList.add('is-loaded');
        syncTheme(currentEffectiveTheme());
      });
    }
    if (mobileFrame) {
      mobileFrame.addEventListener('load', function () {
        if (mobileFrame.parentElement) mobileFrame.parentElement.classList.add('is-loaded');
        syncTheme(currentEffectiveTheme());
      });
    }
  })();

  // 4. OS Detection for download recommendation
  function detectOS() {
    var ua = (navigator.userAgent || '').toLowerCase();
    if (ua.indexOf('android') >= 0) return 'android';
    if (ua.indexOf('iphone') >= 0 || ua.indexOf('ipad') >= 0 || ua.indexOf('ipod') >= 0) return 'ios';
    if (ua.indexOf('win') >= 0) return 'win';
    if (ua.indexOf('mac') >= 0) return 'mac';
    if (ua.indexOf('linux') >= 0) return 'linux';
    return 'mac';
  }
  var osKey = detectOS();
  var recCard = $('[data-dl-card="' + osKey + '"]');
  if (recCard) recCard.classList.add('is-recommended');

  // 5. Live release hydration from Cloudflare R2 releases.json
  function fmtMB(bytes) {
    if (!bytes || !isFinite(bytes)) return '';
    return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
  }
  function setHref(selector, url) {
    if (!url || url === 'https://updates.rokbot.cosfoc.com/') return;
    var el = $(selector);
    if (el) el.setAttribute('href', url);
  }
  function applyRelease(manifest) {
    if (!manifest || typeof manifest !== 'object') return;
    var mac = manifest.mac;
    if (mac) {
      var mv = mac.versionName || mac.version;
      var macVerEl = $('[data-dl-ver="mac"]');
      if (macVerEl && mv) {
        var msz = fmtMB(mac.dmgSize || mac.size);
        macVerEl.textContent = 'v' + String(mv).replace(/^v/, '') + ' · Apple Silicon' + (msz ? ' · ' + msz : '');
      }
      setHref('[data-dl-link="mac"]', mac.dmgUrl || mac.url);
      setHref('[data-dl-link="mac-zip"]', mac.zipUrl || mac.latestZipUrl);
    }
    var win = manifest.win;
    if (win) {
      var wv = win.versionName || win.version;
      var winVerEl = $('[data-dl-ver="win"]');
      if (winVerEl && wv) {
        var wsz = fmtMB(win.exeSize || win.size);
        winVerEl.textContent = 'v' + String(wv).replace(/^v/, '') + ' · NSIS + ZIP' + (wsz ? ' · ' + wsz : '');
      }
      setHref('[data-dl-link="win"]', win.exeUrl || win.installerUrl || win.url);
      setHref('[data-dl-link="win-zip"]', win.zipUrl || win.latestZipUrl);
    }
    var linux = manifest.linux;
    if (linux) {
      var lv = linux.versionName || linux.version;
      var linuxVerEl = $('[data-dl-ver="linux"]');
      if (linuxVerEl && lv) {
        linuxVerEl.textContent = 'v' + String(lv).replace(/^v/, '') + ' · x64 / arm64';
      }
      setHref('[data-dl-link="linux"]', linux.appImageUrl || linux.url);
      setHref('[data-dl-link="linux-deb"]', linux.debUrl || linux.latestDebUrl);
      if (linux.arm64) {
        setHref('[data-dl-link="linux-arm64"]', linux.arm64.appImageUrl || linux.arm64.latestAppImageUrl);
        setHref('[data-dl-link="linux-arm64-deb"]', linux.arm64.debUrl || linux.arm64.latestDebUrl);
      }
    }
    var android = manifest.android;
    if (android) {
      var av = android.versionName || android.version;
      var androidVerEl = $('[data-dl-ver="android"]');
      if (androidVerEl && av) {
        var asz = fmtMB(android.apkSize || android.size);
        androidVerEl.textContent = 'v' + String(av).replace(/^v/, '') + (asz ? ' · ' + asz : '');
      }
      setHref('[data-dl-link="android"]', android.apkUrl || android.url);
      if (android.deltas && android.deltas.length > 0) {
        var dEl = $('[data-delta-badge="android"]');
        if (dEl) {
          var ds = fmtMB(android.deltas[0].size);
          dEl.textContent = isEn ? ('Delta OTA ' + ds) : ('增量补丁 ' + ds);
        }
      }
    }
    var ios = manifest.ios;
    if (ios) {
      var iv = ios.versionName || ios.version;
      var iosVerEl = $('[data-dl-ver="ios"]');
      if (iosVerEl && iv) {
        var isz = fmtMB(ios.size);
        iosVerEl.textContent = 'v' + String(iv).replace(/^v/, '') + (isz ? ' · ' + isz : '');
      }
      setHref('[data-dl-link="ios"]', ios.ipaUrl || ios.url);
    }
    var host = manifest.host;
    if (host) {
      var hostVerEl = $('[data-dl-ver="host"]');
      if (host.disabled === true) {
        if (hostVerEl) {
          hostVerEl.textContent = isEn ? 'In Development · Use Legacy Host' : '开发中 · 请使用旧版 Host';
        }
      } else {
        var hv = host.versionName || host.version;
        if (hostVerEl && hv) {
          var hsz = fmtMB(host.size);
          hostVerEl.textContent = 'v' + String(hv).replace(/^v/, '') + ' · Node ≥ 24' + (hsz ? ' · ' + hsz : '');
        }
        setHref('[data-dl-link="host"]', host.url || host.downloadUrl);
        setHref('[data-dl-link="host-script"]', host.installScriptUrl);
      }
    }
    var web = manifest.web;
    if (web) {
      setHref('[data-dl-link="web"]', web.url || web.downloadUrl);
    }
    var heroVer = $('#heroVersionLabel');
    if (heroVer && mac && mac.version) {
      var parts = ['Desktop v' + mac.version];
      if (host && host.version && !host.disabled) parts.push('Host v' + host.version);
      if (android && android.versionName) parts.push('Android v' + android.versionName);
      if (ios && ios.versionName) parts.push('iOS v' + ios.versionName);
      heroVer.textContent = parts.join(' · ');
    }
  }
  if (typeof fetch === 'function' && location.protocol.indexOf('http') === 0) {
    fetch('https://updates.rokbot.cosfoc.com/releases.json', { mode: 'cors' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(applyRelease)
      .catch(function () {});
  }

  // 6. Gallery Lightbox
  var lb = $('#lightbox');
  var lbImg = $('#lightboxImg');
  var lbCap = $('#lightboxCaption');
  var lbClose = $('#lightboxClose');
  function openLb(src, cap) {
    if (!lb || !lbImg) return;
    lbImg.src = src;
    lbImg.alt = cap || '';
    if (lbCap) lbCap.textContent = cap || '';
    lb.classList.add('is-open');
  }
  function closeLb() {
    if (lb) lb.classList.remove('is-open');
  }
  $$('[data-zoom]').forEach(function (el) {
    el.addEventListener('click', function () {
      var img = el.tagName === 'IMG' ? el : $('img', el);
      if (img) openLb(img.src, el.getAttribute('data-caption') || img.alt);
    });
  });
  if (lbClose) lbClose.addEventListener('click', closeLb);
  if (lb) {
    lb.addEventListener('click', function (e) {
      if (e.target === lb) closeLb();
    });
  }
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') closeLb();
  });

  // 7. Lazy-load Launch Videos (supports multiple video cards cleanly)
  $$('.video-box').forEach(function (box) {
    var btn = $('.video-play-btn', box);
    if (!btn) return;
    btn.addEventListener('click', function () {
      var src = btn.getAttribute('data-video-src');
      var poster = btn.getAttribute('data-video-poster');
      if (!src) return;
      $$('.video-box video').forEach(function (other) {
        if (!other.paused) other.pause();
      });
      var v = document.createElement('video');
      v.src = src;
      if (poster) v.poster = poster;
      v.controls = true;
      v.autoplay = true;
      v.playsInline = true;
      box.innerHTML = '';
      box.appendChild(v);
    });
  });

  // 8. Copy code buttons
  $$('[data-copy-target]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var target = $(btn.getAttribute('data-copy-target'));
      if (!target) return;
      var text = target.textContent || '';
      var orig = btn.textContent;
      function done() {
        btn.textContent = isEn ? 'Copied' : '已复制';
        setTimeout(function () { btn.textContent = orig; }, 1600);
      }
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(done).catch(done);
      } else {
        done();
      }
    });
  });
})();
