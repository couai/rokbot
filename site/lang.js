// Clean language switcher between / (zh-CN) and /en/ (en), plus /changelog/ <-> /en/changelog/
(function () {
  'use strict';
  var KEY = 'rokbot-site-lang';
  var page = document.documentElement.dataset.page || 'zh';
  var params = new URLSearchParams(location.search);
  var q = params.get('lang');

  if (q === 'en' || q === 'zh') {
    try { localStorage.setItem(KEY, q); } catch (e) {}
  }

  document.addEventListener('DOMContentLoaded', function () {
    var links = document.querySelectorAll('[data-lang-switch]');
    for (var i = 0; i < links.length; i++) {
      links[i].addEventListener('click', function () {
        var target = this.getAttribute('data-lang-switch');
        if (target === 'en' || target === 'zh') {
          try { localStorage.setItem(KEY, target); } catch (e) {}
        }
      });
    }
  });

  if (q === 'en' && page === 'zh') {
    location.replace('/en/' + (location.hash || ''));
  } else if (q === 'zh' && page === 'en') {
    location.replace('/' + (location.hash || ''));
  } else if (q === 'en' && page === 'zh-changelog') {
    location.replace('/en/changelog/' + (location.hash || ''));
  } else if (q === 'zh' && page === 'en-changelog') {
    location.replace('/changelog/' + (location.hash || ''));
  } else if (q === 'en' && page === 'zh-blog') {
    location.replace('/en/blog/' + (location.hash || ''));
  } else if (q === 'zh' && page === 'en-blog') {
    location.replace('/blog/' + (location.hash || ''));
  } else if ((q === 'en' && page === 'zh-blog-article') || (q === 'zh' && page === 'en-blog-article')) {
    var alt = document.documentElement.dataset.altHref;
    if (alt) location.replace(alt + (location.hash || ''));
  }
})();
