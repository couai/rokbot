// Bilingual switcher (zh / en): supports ?lang=zh|en, static /en/ page (data-page="en"), localStorage, and browser locale fallback.
// Placeholder domain: SITE_URL = 'https://rokbot.cosfoc.com'
(function () {
  'use strict';
  var root = document.documentElement;
  var KEY = 'rokbot-lang';
  var page = root.dataset.page || '';
  var is404 = page === '404';
  var isStaticEn = page === 'en' || page === 'en-changelog';
  var isChangelog = page === 'changelog' || page === 'en-changelog';
  var metaDesc = document.querySelector('meta[name="description"]');

  var TITLES = {
    zh: 'RokBot · 私有自托管 AI Bot 团队、云电脑与六端原生客户端',
    en: 'RokBot · Self-Hosted AI Bot Team, Linux Cloud Desktop & 6 Native Clients'
  };
  var DESCS = {
    zh: 'RokBot 是部署在你自己服务器上的私有自托管 AI Bot 团队：Docker 一键部署 Host 与 Linux 云电脑（box），支持 OpenAI / Anthropic 兼容模型、7 个场景路由与 8 级备用链、流式分句语音通话、任务进度胶囊与主动互动、多租户隔离与内置 Tailcat 组网，数据全留本地，配套 macOS、Windows、Linux、Android、iOS 与网页客户端。',
    en: 'RokBot is a self-hosted private AI Bot team on your own server: Docker Host and Linux execution desktop (box) with live VNC takeover, bring-your-own OpenAI / Anthropic-compatible models with 7 per-scenario routes and up to 8 fallbacks, streaming sentence-chunked voice calls, task progress capsule and proactive check-ins, multi-user isolation, built-in Tailcat networking, zero telemetry, and native clients for macOS, Windows, Linux, Android, iOS, and Web.'
  };
  var CHANGELOG_TITLES = {
    zh: '更新日志 · RokBot',
    en: 'Changelog · RokBot'
  };
  var CHANGELOG_DESCS = {
    zh: 'RokBot 各版本完整更新记录与交互演示：覆盖 v2026.12.07（1.7.5 与实验性插件/CUA/聊天页内编码抽屉）、v2026.12.06、v2026.12.05（流式语音与任务胶囊）、v2026.12.03、v2026.12.01 与 v2026.11.27。',
    en: 'Complete version changelog and interactive highlights for RokBot, covering v2026.12.07 (1.7.5, experimental plugin system, CUA Driver & in-chat coding drawer), v2026.12.06, v2026.12.05, v2026.12.03, v2026.12.01, and v2026.11.27.'
  };

  function set(l) {
    var lang = l === 'en' ? 'en' : 'zh';
    root.dataset.lang = lang;
    root.lang = lang === 'en' ? 'en' : 'zh-CN';
    if (is404) {
      document.title = '404 · RokBot';
    } else if (isChangelog) {
      document.title = CHANGELOG_TITLES[lang];
      if (metaDesc) metaDesc.setAttribute('content', CHANGELOG_DESCS[lang]);
    } else {
      document.title = TITLES[lang];
      if (metaDesc) metaDesc.setAttribute('content', DESCS[lang]);
    }
    document.dispatchEvent(new CustomEvent('rokbot:lang', { detail: lang }));
  }

  var q = new URLSearchParams(location.search).get('lang');
  if (isStaticEn) {
    if (q === 'zh') {
      try { localStorage.setItem(KEY, 'zh'); } catch (e) {}
      location.replace((isChangelog ? '/changelog/' : '/') + (location.hash || ''));
      return;
    }
    set('en');
  } else {
    var saved = null;
    try { saved = localStorage.getItem(KEY); } catch (e) {}
    set(q === 'en' || q === 'zh' ? q : saved || (/^zh/i.test(navigator.language || '') ? 'zh' : 'en'));
  }

  window.rokbotLang = {
    get: function () { return root.dataset.lang === 'en' ? 'en' : 'zh'; },
    set: function (l) {
      var next = l === 'en' ? 'en' : 'zh';
      try { localStorage.setItem(KEY, next); } catch (e) {}
      if (isStaticEn && next === 'zh') {
        location.href = (isChangelog ? '/changelog/' : '/') + (location.hash || '');
        return;
      }
      set(next);
    }
  };

  var btn = document.getElementById('langBtn');
  if (btn) {
    btn.addEventListener('click', function () {
      var next = root.dataset.lang === 'en' ? 'zh' : 'en';
      window.rokbotLang.set(next);
    });
  }
})();
