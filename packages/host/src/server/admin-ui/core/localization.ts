export const ADMIN_UI_CORE_LOCALIZATION_JS = `
  var SUPPORTED_LOCALES = [
    ['zh-CN', '简体中文'], ['zh-TW', '繁體中文'], ['en', 'English'],
    ['af', 'Afrikaans'], ['ar', 'العربية'], ['bn', 'বাংলা'],
    ['cs', 'Čeština'], ['da', 'Dansk'], ['de', 'Deutsch'],
    ['el', 'Ελληνικά'], ['es', 'Español'], ['fi', 'Suomi'],
    ['fr', 'Français'], ['ha', 'Hausa'], ['he', 'עברית'],
    ['hi', 'हिन्दी'], ['hu', 'Magyar'], ['id', 'Bahasa Indonesia'],
    ['it', 'Italiano'], ['ja', '日本語'], ['ko', '한국어'],
    ['mr', 'मराठी'], ['nb', 'Norsk bokmål'], ['nl', 'Nederlands'],
    ['pl', 'Polski'], ['pt', 'Português (Brasil)'], ['pt-PT', 'Português (Portugal)'],
    ['ru', 'Русский'], ['sl', 'Slovenščina'], ['sv', 'Svenska'],
    ['sw', 'Kiswahili'], ['ta', 'தமிழ்'], ['te', 'తెలుగు'],
    ['th', 'ไทย'], ['tr', 'Türkçe'], ['uk', 'Українська'],
    ['ur', 'اردو'], ['vi', 'Tiếng Việt']
  ];
  var LOCALE_OPTIONS = SUPPORTED_LOCALES;
  var RTL_LOCALES = { ar: true, he: true, ur: true };
  var localePacks = {};

  function normalizeLang(raw) {
    if (!raw || raw === 'zh') return 'zh-CN';
    var s = String(raw).trim().replace(/_/g, '-');
    var low = s.toLowerCase();
    if (low === 'zh-cn' || low === 'zh-sg' || low.indexOf('zh-hans') === 0) return 'zh-CN';
    if (low === 'zh-tw' || low === 'zh-hk' || low === 'zh-mo' || low.indexOf('zh-hant') === 0) return 'zh-TW';
    if (low === 'pt-pt') return 'pt-PT';
    if (low === 'pt' || low === 'pt-br') return 'pt';
    if (low === 'no' || low === 'nb' || low === 'nn') return 'nb';
    if (low === 'iw') return 'he';
    if (low === 'in') return 'id';
    for (var i = 0; i < SUPPORTED_LOCALES.length; i++) {
      if (SUPPORTED_LOCALES[i][0].toLowerCase() === low) return SUPPORTED_LOCALES[i][0];
    }
    var pri = low.split('-')[0];
    for (var j = 0; j < SUPPORTED_LOCALES.length; j++) {
      if (SUPPORTED_LOCALES[j][0].toLowerCase() === pri) return SUPPORTED_LOCALES[j][0];
    }
    return 'en';
  }

  function applyDocLocale(code) {
    document.documentElement.lang = code;
    document.documentElement.dir = RTL_LOCALES[code] ? 'rtl' : 'ltr';
  }

  async function loadAdminLocalePack(code) {
    var norm = normalizeLang(code);
    if (norm === 'zh-CN' || norm === 'en' || localePacks[norm]) return;
    try {
      var res = await fetch('/admin/api/locales/' + encodeURIComponent(norm));
      if (res.ok) {
        var j = await res.json();
        if (j && j.messages && typeof j.messages === 'object') {
          localePacks[norm] = j.messages;
        }
      }
    } catch (e) {}
  }

  function langSelectHtml(id) {
    var cur = normalizeLang(state.lang);
    var opts = SUPPORTED_LOCALES.map(function (entry) {
      return '<option value="' + esc(entry[0]) + '"' + (cur === entry[0] ? ' selected' : '') + '>' + esc(entry[1]) + '</option>';
    }).join('');
    return '<select id="' + esc(id) + '" class="select" data-select-pill="1">' + opts + '</select>';
  }
`;
