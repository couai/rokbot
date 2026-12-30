export const ADMIN_UI_CORE_BRAND_TILES_JS = `
  /* ==================== BRAND LOGO TILES & AUTHENTIC ICONS ==================== */
  function resolveModelBrandKey(name, baseUrl, extra) {
    var nameExtra = ((name || '') + ' ' + (extra || '')).toLowerCase();
    var url = (baseUrl || '').toLowerCase();
    var hay = nameExtra + ' ' + url;
    if (hay.indexOf('copilot') !== -1 || hay.indexOf('githubcopilot') !== -1) return 'githubcopilot';
    if (hay.indexOf('github') !== -1) return 'github';
    if (hay.indexOf('geminicli') !== -1 || hay.indexOf('gemini cli') !== -1) return 'geminicli';
    if (hay.indexOf('gemini') !== -1 || hay.indexOf('aistudio') !== -1 || hay.indexOf('antigravity') !== -1) return 'gemini';
    if (hay.indexOf('vertex') !== -1) return 'vertexai';
    if (hay.indexOf('google') !== -1) return 'google';
    if (hay.indexOf('opencode') !== -1) return 'opencode';
    if (hay.indexOf('fishaudio') !== -1 || hay.indexOf('fish.audio') !== -1 || hay.indexOf('fish audio') !== -1 || hay.indexOf('fish-audio') !== -1) return 'fishaudio';
    if (hay.indexOf('elevenlabs') !== -1) return 'elevenlabs';
    if (hay.indexOf('deepgram') !== -1) return 'deepgram';
    if (hay.indexOf('fal.run') !== -1 || hay.indexOf('fal.ai') !== -1 || hay.indexOf('fal-ai') !== -1) return 'fal';
    if (hay.indexOf('zcode') !== -1) return 'zcode';
    if (hay.indexOf('qoder') !== -1 || hay.indexOf('qwenwork') !== -1) return 'qoder';
    if (hay.indexOf('devin') !== -1) return 'devin';
    if (hay.indexOf('commandcode') !== -1 || hay.indexOf('command code') !== -1) return 'commandcode';
    if (hay.indexOf('factory') !== -1) return 'factory';
    if (hay.indexOf('mimo') !== -1) return 'mimo';
    if (/(?:^|[^a-z0-9])zed(?:$|[^a-z0-9])/.test(nameExtra)) return 'zed';
    if (hay.indexOf('claude') !== -1 || hay.indexOf('sonnet') !== -1 || hay.indexOf('opus') !== -1 || hay.indexOf('haiku') !== -1) return 'claude';
    if (hay.indexOf('anthropic') !== -1) return 'anthropic';
    if (hay.indexOf('deepseek') !== -1 || /(?:^|[^a-z0-9])ds(?:$|[^a-z0-9])/.test(nameExtra)) return 'deepseek';
    if (hay.indexOf('bailian') !== -1 || hay.indexOf('dashscope') !== -1 || hay.indexOf('百炼') !== -1) return 'bailian';
    if (hay.indexOf('qwen') !== -1 || hay.indexOf('qwq') !== -1 || hay.indexOf('tongyi') !== -1 || hay.indexOf('通义') !== -1) return 'qwen';
    if (hay.indexOf('volcengine') !== -1 || hay.indexOf('ark.cn-') !== -1 || hay.indexOf('火山') !== -1) return 'volcengine';
    if (hay.indexOf('doubao') !== -1 || hay.indexOf('豆包') !== -1) return 'doubao';
    if (hay.indexOf('silicon') !== -1 || hay.indexOf('硅基') !== -1) return 'siliconflow';
    if (hay.indexOf('zhipu') !== -1 || hay.indexOf('bigmodel') !== -1 || hay.indexOf('glm') !== -1 || hay.indexOf('智谱') !== -1) return 'zhipu';
    if (hay.indexOf('kimi') !== -1) return 'kimi';
    if (hay.indexOf('moonshot') !== -1 || hay.indexOf('月之暗面') !== -1) return 'moonshot';
    if (hay.indexOf('minimax') !== -1) return 'minimax';
    if (hay.indexOf('stepfun') !== -1 || hay.indexOf('阶跃') !== -1) return 'stepfun';
    if (hay.indexOf('hunyuan') !== -1 || hay.indexOf('混元') !== -1 || hay.indexOf('tencent') !== -1) return 'hunyuan';
    if (hay.indexOf('wenxin') !== -1 || hay.indexOf('ernie') !== -1 || hay.indexOf('文心') !== -1) return 'wenxin';
    if (hay.indexOf('qianfan') !== -1 || hay.indexOf('baidu') !== -1 || hay.indexOf('百度') !== -1) return 'baiducloud';
    if (hay.indexOf('lingyi') !== -1 || hay.indexOf('01.ai') !== -1 || hay.indexOf('零一') !== -1 || nameExtra === 'yi') return 'yi';
    if (hay.indexOf('modelscope') !== -1 || hay.indexOf('魔搭') !== -1) return 'modelscope';
    if (hay.indexOf('grok') !== -1) return 'grok';
    if (hay.indexOf('xai') !== -1 || hay.indexOf('api.x.ai') !== -1) return 'xai';
    if (hay.indexOf('groq') !== -1) return 'groq';
    if (hay.indexOf('openrouter') !== -1) return 'openrouter';
    if (hay.indexOf('mistral') !== -1 || hay.indexOf('codestral') !== -1) return 'mistral';
    if (hay.indexOf('together') !== -1) return 'together';
    if (hay.indexOf('fireworks') !== -1) return 'fireworks';
    if (hay.indexOf('perplexity') !== -1) return 'perplexity';
    if (hay.indexOf('nvidia') !== -1) return 'nvidia';
    if (hay.indexOf('cerebras') !== -1) return 'cerebras';
    if (hay.indexOf('azure') !== -1) return 'azure';
    if (hay.indexOf('bedrock') !== -1) return 'bedrock';
    if (hay.indexOf('huggingface') !== -1 || hay.indexOf('hugging face') !== -1) return 'huggingface';
    if (hay.indexOf('302.ai') !== -1 || hay.indexOf('ai302') !== -1) return 'ai302';
    if (hay.indexOf('aihubmix') !== -1) return 'aihubmix';
    if (hay.indexOf('newapi') !== -1 || hay.indexOf('oneapi') !== -1) return 'newapi';
    if (hay.indexOf('ollama') !== -1 || hay.indexOf('11434') !== -1) return 'ollama';
    if (hay.indexOf('lmstudio') !== -1 || hay.indexOf('lm studio') !== -1 || hay.indexOf('1234') !== -1) return 'lmstudio';
    if (hay.indexOf('vllm') !== -1) return 'vllm';
    if (hay.indexOf('llamacpp') !== -1 || hay.indexOf('llama.cpp') !== -1) return 'llamacpp';
    if (hay.indexOf('cloudflare') !== -1) return 'cloudflare';
    if (hay.indexOf('cohere') !== -1) return 'cohere';
    if (hay.indexOf('replicate') !== -1) return 'replicate';
    if (hay.indexOf('cursor') !== -1) return 'cursor';
    if (hay.indexOf('workbuddy') !== -1) return 'workbuddy';
    if (hay.indexOf('trae') !== -1) return 'trae';
    if (hay.indexOf('kiro') !== -1) return 'kiro';
    if (hay.indexOf('poe') !== -1) return 'poe';
    if (hay.indexOf('novita') !== -1) return 'novita';
    if (hay.indexOf('chutes') !== -1) return 'chutes';
    if (hay.indexOf('gitee') !== -1) return 'giteeai';
    if (hay.indexOf('infinigence') !== -1 || hay.indexOf('infini-ai') !== -1) return 'infinigence';
    if (hay.indexOf('packyapi') !== -1) return 'packyapi';
    if (nameExtra.indexOf('openai') !== -1 || url.indexOf('api.openai.com') !== -1 || hay.indexOf('chatgpt') !== -1 || hay.indexOf('codex') !== -1 || hay.indexOf('gpt-') !== -1 || hay.indexOf('gpt') !== -1 || /(?:^|[^a-z0-9])o[134]-/.test(nameExtra)) return 'openai';
    if (hay.indexOf('demo') !== -1) return 'demo';
    return 'custom-oauth';
  }

  function resolveProfileBrandKey(prof, prov) {
    var k = resolveModelBrandKey(prov ? prov.name : '', prov ? prov.baseUrl : '', (prov && prov.oauthProviderId) || '');
    if (k === 'custom-oauth' && prof) {
      var mk = resolveModelBrandKey(prof.model || '', '', prof.name || '');
      if (mk !== 'custom-oauth') return mk;
    }
    return k;
  }

  var MP_CHEV_SVG = '<svg class="mp-trigger-chev" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M4.2 6.2 8 10l3.8-3.8"/></svg>';

  function renderProviderIcon(key, sizePx, customSvg) {
    var px = Number(sizePx || 18);
    var map = (typeof window !== 'undefined' && window.ROKBOT_PROVIDER_ICONS) || {};
    var k = String(key || '').toLowerCase();
    var svgStr = customSvg || map[k] || '';
    if (!svgStr) {
      if (k === 'github-copilot') svgStr = map.githubcopilot || '';
      else if (k === 'google-gemini') svgStr = map.geminicli || map.gemini || '';
      else if (k === 'qwen-portal') svgStr = map.qwen || '';
      else if (k === 'anthropic-claude') svgStr = map.claude || map.anthropic || '';
      else if (k === 'openai-codex') svgStr = map.openai || '';
    }
    if (svgStr) {
      if (String(svgStr).indexOf('data:image/') === 0) {
        return '<img class="mq-brand-svg" src="' + esc(svgStr) + '" width="' + px + '" height="' + px + '" alt="" style="width:' + px + 'px;height:' + px + 'px;border-radius:5px;object-fit:contain;flex-shrink:0" />';
      }
      return '<span class="mq-brand-svg" style="width:' + px + 'px;height:' + px + 'px;font-size:' + px + 'px;display:inline-flex;align-items:center;justify-content:center;flex-shrink:0;color:var(--text-primary)">' + svgStr + '</span>';
    }
    return '<span class="mq-brand-svg" style="width:' + px + 'px;height:' + px + 'px;border-radius:5px;background:var(--bg-surface-2);color:var(--text-secondary);font-size:' + Math.max(9, Math.round(px * 0.5)) + 'px;font-weight:700;display:inline-flex;align-items:center;justify-content:center;flex-shrink:0">' + esc((k || 'AI').slice(0, 1).toUpperCase()) + '</span>';
  }

  function renderBrandLogoTile(key, label, sizeCls) {
    var k = String(key || '').toLowerCase();
    var map = (typeof window !== 'undefined' && window.ROKBOT_PROVIDER_ICONS) || {};
    var alias = k === 'github-copilot' ? 'githubcopilot' : (k === 'google-gemini' ? 'geminicli' : (k === 'qwen-portal' ? 'qwen' : (k === 'anthropic-claude' ? 'claude' : (k === 'openai-codex' ? 'openai' : k))));
    if (map[alias]) {
      var pxA = sizeCls === 'xs' ? 18 : (sizeCls === 'sm' ? 30 : (sizeCls === 'lg' ? 40 : 34));
      var iconPx = sizeCls === 'xs' ? 16 : (sizeCls === 'sm' ? 20 : (sizeCls === 'lg' ? 24 : 22));
      if (sizeCls === 'xs') {
        return renderProviderIcon(alias, iconPx);
      }
      var brA = sizeCls === 'sm' ? 8 : 10;
      return '<div class="model-brand-tile' + (sizeCls ? ' ' + sizeCls : '') + '" style="width:' + pxA + 'px;height:' + pxA + 'px;border-radius:' + brA + 'px;background:var(--bg-surface-2);border:1px solid var(--border-subtle);color:var(--text-primary)">' + renderProviderIcon(alias, iconPx) + '</div>';
    }
    var px = sizeCls === 'xs' ? 20 : (sizeCls === 'sm' ? 34 : (sizeCls === 'lg' ? 44 : 40));
    var br = sizeCls === 'xs' ? 6 : (sizeCls === 'sm' ? 10 : 12);
    var bg = '#F4F4F5';
    var border = '1px solid rgba(15,23,42,0.08)';
    var svg = '';

    if (k === 'openai') {
      bg = '#10A37F'; border = 'none';
      svg = '<svg viewBox="0 0 24 24" width="60%" height="60%" fill="none" stroke="#fff" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3.2c2.1 0 3.9 1.2 4.7 3 1.9.3 3.5 1.8 3.9 3.7.4 1.9-.4 3.9-2 5 .3 1.9-.7 3.8-2.4 4.7-1.7.9-3.8.6-5.2-.7-1.4 1.3-3.5 1.6-5.2.7-1.7-.9-2.7-2.8-2.4-4.7-1.6-1.1-2.4-3.1-2-5 .4-1.9 2-3.4 3.9-3.7.8-1.8 2.6-3 4.7-3z"/><circle cx="12" cy="12" r="2.6"/></svg>';
    } else if (k === 'anthropic' || k === 'claude') {
      bg = '#D97757'; border = 'none';
      svg = '<svg viewBox="0 0 24 24" width="58%" height="58%" fill="none"><path d="M14.2 5.2h2.4L21 18.8h-2.5l-1.1-3.3h-4.1l-1.1 3.3H9.7l4.5-13.6zm-.1 8.1h2.5l-1.2-3.9-1.3 3.9zM7.6 5.2H10L5.5 18.8H3L7.6 5.2z" fill="#fff"/></svg>';
    } else if (k === 'google' || k === 'gemini' || k === 'gemini-cli') {
      bg = '#FFFFFF';
      svg = '<svg viewBox="0 0 24 24" width="60%" height="60%"><defs><linearGradient id="rbGem" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#4285F4"/><stop offset="50%" stop-color="#8B5CF6"/><stop offset="100%" stop-color="#EC4899"/></linearGradient></defs><path d="M12 2.5C12.8 7.5 16.5 11.2 21.5 12C16.5 12.8 12.8 16.5 12 21.5C11.2 16.5 7.5 12.8 2.5 12C7.5 11.2 11.2 7.5 12 2.5Z" fill="url(#rbGem)"/></svg>';
    } else if (k === 'github' || k === 'github-copilot') {
      bg = '#18181B'; border = 'none';
      svg = '<svg viewBox="0 0 24 24" width="60%" height="60%" fill="#fff"><path d="M12 2C6.48 2 2 6.58 2 12.22c0 4.52 2.86 8.35 6.84 9.7.5.1.68-.22.68-.48v-1.7c-2.78.62-3.37-1.2-3.37-1.2-.45-1.18-1.11-1.5-1.11-1.5-.91-.64.07-.62.07-.62 1 .07 1.53 1.06 1.53 1.06.9 1.57 2.35 1.12 2.92.85.09-.66.35-1.12.64-1.38-2.22-.26-4.55-1.14-4.55-5.06 0-1.12.39-2.03 1.03-2.75-.1-.26-.45-1.3.1-2.71 0 0 .84-.27 2.75 1.05A9.4 9.4 0 0112 6.84c.85 0 1.71.12 2.51.34 1.91-1.32 2.75-1.05 2.75-1.05.55 1.41.2 2.45.1 2.71.64.72 1.03 1.63 1.03 2.75 0 3.93-2.34 4.8-4.57 5.05.36.32.68.94.68 1.9v2.82c0 .27.18.59.69.48A10.22 10.22 0 0022 12.22C22 6.58 17.52 2 12 2z"/></svg>';
    } else if (k === 'qwen' || k === 'qwen-portal') {
      bg = '#615CED'; border = 'none';
      svg = '<svg viewBox="0 0 24 24" width="60%" height="60%" fill="none" stroke="#fff" stroke-width="2" stroke-linejoin="round"><polygon points="12,3 20,7.5 20,16.5 12,21 4,16.5 4,7.5"/><path d="M12 8.2L15.4 10.2V14L12 16L8.6 14V10.2Z"/></svg>';
    } else if (k === 'deepseek') {
      bg = '#4D6BFE'; border = 'none';
      svg = '<svg viewBox="0 0 24 24" width="62%" height="62%" fill="#fff"><path d="M19.2 10.4c-.7-3.1-3.4-5.2-6.7-5.2-3.8 0-6.9 3-6.9 6.8 0 3.8 3.1 6.8 7 6.8 2.8 0 5.1-1.5 6.2-3.9.2-.4-.1-.8-.5-.7-1.1.3-2.2.1-3.1-.6 1.5-.2 2.9-1.2 4-3.2zM10.5 11a1.1 1.1 0 110 2.2 1.1 1.1 0 010-2.2z"/></svg>';
    } else if (k === 'xai' || k === 'grok') {
      bg = '#09090B'; border = 'none';
      svg = '<svg viewBox="0 0 24 24" width="58%" height="58%" fill="none" stroke="#fff" stroke-width="2.1" stroke-linecap="round"><path d="M6.5 17.5L17.5 6.5"/><path d="M7 7.5l9.5 9.5"/><circle cx="12" cy="12" r="7.5" stroke-opacity="0.4"/></svg>';
    } else if (k === 'openrouter') {
      bg = '#6366F1'; border = 'none';
      svg = '<svg viewBox="0 0 24 24" width="60%" height="60%" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="12" r="2.2"/><circle cx="18" cy="7" r="2.2"/><circle cx="18" cy="17" r="2.2"/><path d="M8.2 11.4l7.6-3.6M8.2 12.6l7.6 3.6"/></svg>';
    } else if (k === 'groq') {
      bg = '#F55036'; border = 'none';
      svg = '<svg viewBox="0 0 24 24" width="60%" height="60%" fill="none" stroke="#fff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M16.5 8.5A6 6 0 1018 12h-5.5v3.5"/></svg>';
    } else if (k === 'ollama') {
      bg = '#18181B'; border = 'none';
      svg = '<svg viewBox="0 0 24 24" width="60%" height="60%" fill="#fff"><path d="M8.5 4.5c1 0 1.8 1.1 2.1 2.6.9-.2 1.9-.2 2.8 0 .3-1.5 1.1-2.6 2.1-2.6 1.1 0 1.8 1.3 1.7 3 1.2 1.1 1.8 2.7 1.8 4.6 0 3.7-3 6.4-7 6.4s-7-2.7-7-6.4c0-1.9.6-3.5 1.8-4.6-.1-1.7.6-3 1.7-3z"/><circle cx="9.6" cy="11.6" r="1" fill="#18181B"/><circle cx="14.4" cy="11.6" r="1" fill="#18181B"/></svg>';
    } else if (k === 'moonshot' || k === 'kimi') {
      bg = '#0F172A'; border = 'none';
      svg = '<svg viewBox="0 0 24 24" width="58%" height="58%" fill="#fff"><path d="M14.8 4.4A7.6 7.6 0 1019.6 16a6.4 6.4 0 01-4.8-11.6z"/></svg>';
    } else if (k === 'zhipu') {
      bg = '#2563EB'; border = 'none';
      svg = '<svg viewBox="0 0 24 24" width="58%" height="58%" fill="none" stroke="#fff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 7h12L6 17h12"/></svg>';
    } else if (k === 'minimax') {
      bg = '#E11D48'; border = 'none';
      svg = '<svg viewBox="0 0 24 24" width="60%" height="60%" fill="none" stroke="#fff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 16V8l4.5 5L12 8l3.5 5L20 8v8"/></svg>';
    } else if (k === 'gmail') {
      bg = '#FFFFFF';
      svg = '<svg viewBox="0 0 24 24" width="60%" height="60%"><path d="M3 7.5v9A1.5 1.5 0 004.5 18H7v-6.5l5 3.8 5-3.8V18h2.5a1.5 1.5 0 001.5-1.5v-9L12 13.8 3 7.5z" fill="#EA4335"/><path d="M3 7.5L7 10.5V18H4.5A1.5 1.5 0 013 16.5v-9z" fill="#4285F4"/><path d="M21 7.5L17 10.5V18h2.5a1.5 1.5 0 001.5-1.5v-9z" fill="#34A853"/></svg>';
    } else if (k.indexOf('google-calendar') !== -1) {
      bg = '#FFFFFF';
      svg = '<svg viewBox="0 0 24 24" width="60%" height="60%"><rect x="4" y="4" width="16" height="16" rx="3" fill="#fff" stroke="#4285F4" stroke-width="2"/><path d="M4 9h16" stroke="#4285F4" stroke-width="2"/><text x="12" y="16.5" text-anchor="middle" font-size="7.5" font-weight="800" fill="#1A73E8">31</text></svg>';
    } else if (k.indexOf('google-drive') !== -1) {
      bg = '#FFFFFF';
      svg = '<svg viewBox="0 0 24 24" width="60%" height="60%"><polygon points="12,4 5.5,15.5 9,15.5 15.5,4" fill="#0F9D58"/><polygon points="12,4 18.5,15.5 15,15.5 8.5,4" fill="#F4B400"/><polygon points="5.5,15.5 18.5,15.5 16.5,19 7.5,19" fill="#4285F4"/></svg>';
    } else if (k.indexOf('google-docs') !== -1) {
      bg = '#FFFFFF';
      svg = '<svg viewBox="0 0 24 24" width="60%" height="60%"><rect x="5" y="3" width="14" height="18" rx="2" fill="#4285F4"/><path d="M8.5 9h7M8.5 12.5h7M8.5 16h4.5" stroke="#fff" stroke-width="1.8" stroke-linecap="round"/></svg>';
    } else if (k.indexOf('google-sheets') !== -1) {
      bg = '#FFFFFF';
      svg = '<svg viewBox="0 0 24 24" width="60%" height="60%"><rect x="5" y="3" width="14" height="18" rx="2" fill="#0F9D58"/><path d="M8.5 9h7M8.5 13h7M12 9v8" stroke="#fff" stroke-width="1.6"/></svg>';
    } else if (k.indexOf('outlook') !== -1) {
      bg = '#FFFFFF';
      svg = '<svg viewBox="0 0 24 24" width="60%" height="60%"><rect x="4" y="5" width="16" height="14" rx="2.5" fill="#0078D4"/><circle cx="12" cy="12" r="3.4" fill="none" stroke="#fff" stroke-width="1.9"/></svg>';
    } else if (k === 'notion') {
      bg = '#FFFFFF';
      svg = '<svg viewBox="0 0 24 24" width="58%" height="58%"><rect x="4" y="4" width="16" height="16" rx="2.5" fill="#18181B"/><path d="M8.5 16.5v-9h2l3.8 5.8V7.5h1.7v9h-2l-3.8-5.8v5.8H8.5z" fill="#fff"/></svg>';
    } else if (k === 'slack') {
      bg = '#FFFFFF';
      svg = '<svg viewBox="0 0 24 24" width="60%" height="60%"><rect x="9.5" y="3" width="2.4" height="7" rx="1.2" fill="#E01E5A"/><rect x="12.5" y="14" width="2.4" height="7" rx="1.2" fill="#2EB67D"/><rect x="3" y="12.5" width="7" height="2.4" rx="1.2" fill="#36C5F0"/><rect x="14" y="9.5" width="7" height="2.4" rx="1.2" fill="#ECB22E"/></svg>';
    } else if (k === 'discord') {
      bg = '#5865F2'; border = 'none';
      svg = '<svg viewBox="0 0 24 24" width="60%" height="60%" fill="#fff"><path d="M19.5 6.4A14 14 0 0016 5.2l-.4.8a12.5 12.5 0 00-7.2 0L8 5.2a14 14 0 00-3.5 1.2C2.3 9.7 1.8 13 2 16.2a14.5 14.5 0 004.3 2.2l.9-1.5c-.6-.2-1.1-.5-1.6-.8l.4-.3c3 1.4 6.5 1.4 9.5 0l.4.3c-.5.3-1 .6-1.6.8l.9 1.5a14.5 14.5 0 004.3-2.2c.3-3.6-.5-6.9-2-9.8zM9.2 14.1c-.9 0-1.6-.8-1.6-1.7s.7-1.7 1.6-1.7c.9 0 1.6.8 1.6 1.7s-.7 1.7-1.6 1.7zm5.6 0c-.9 0-1.6-.8-1.6-1.7s.7-1.7 1.6-1.7c.9 0 1.6.8 1.6 1.7s-.7 1.7-1.6 1.7z"/></svg>';
    } else if (k === 'telegram') {
      bg = '#229ED9'; border = 'none';
      svg = '<svg viewBox="0 0 24 24" width="58%" height="58%" fill="#fff"><path d="M20.4 5.2L3.8 11.6c-1.1.4-1.1 1.1-.2 1.4l4.3 1.3 1.6 5c.2.5.4.7.8.7.4 0 .6-.2.9-.5l2.1-2 4.3 3.2c.8.4 1.4.2 1.6-.7L21.9 6.6c.3-1.2-.5-1.7-1.5-1.4z"/></svg>';
    } else if (k === 'feishu') {
      bg = '#00D6B9'; border = 'none';
      svg = '<svg viewBox="0 0 24 24" width="58%" height="58%" fill="#fff"><path d="M4.5 17.5L13 4.5l6.5 5.2-6 5.8-9 2z"/><path d="M13.5 15.5l5.5 3-7.5 1z" fill="#2563EB"/></svg>';
    } else if (k === 'linear') {
      bg = '#5E6AD2'; border = 'none';
      svg = '<svg viewBox="0 0 24 24" width="58%" height="58%" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="7.5"/><path d="M7.5 16.5l9-9"/></svg>';
    } else if (k === 'gitea' || k === 'forgejo') {
      bg = '#609926'; border = 'none';
      svg = '<svg viewBox="0 0 24 24" width="60%" height="60%" fill="none" stroke="#fff" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M7 9h8v5a4 4 0 01-4 4h0a4 4 0 01-4-4V9z"/><path d="M15 10h2a2 2 0 010 4h-2"/><path d="M10 6l1-2M13 6l1-2"/></svg>';
    } else if (k === 'jira') {
      bg = '#0052CC'; border = 'none';
      svg = '<svg viewBox="0 0 24 24" width="58%" height="58%" fill="#fff"><path d="M12.3 3.5l6 6a1.5 1.5 0 010 2.1l-4.2 4.2-4-4 2.2-2.2-2.2-2.2 2.2-3.9zM7.5 8.5l4.2 4.2-2.2 2.2 2.2 2.2-2.2 3.4-6-6a1.5 1.5 0 010-2.1l4-3.9z"/></svg>';
    } else if (k === 'sentry') {
      bg = '#362D59'; border = 'none';
      svg = '<svg viewBox="0 0 24 24" width="58%" height="58%" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4.5l7.5 13H15M9.5 9l4 7M6.5 14l2.5 3.5H4.5z"/></svg>';
    } else if (k === 'figma') {
      bg = '#1E1E1E'; border = 'none';
      svg = '<svg viewBox="0 0 24 24" width="56%" height="56%"><rect x="7" y="4" width="5" height="5" rx="2.5" fill="#F24E1E"/><rect x="12" y="4" width="5" height="5" rx="2.5" fill="#FF7262"/><rect x="7" y="9" width="5" height="5" rx="2.5" fill="#A259FF"/><circle cx="14.5" cy="11.5" r="2.5" fill="#1ABCFE"/><path d="M7 14h5v2.5a2.5 2.5 0 11-5 0V14z" fill="#0ACF83"/></svg>';
    } else if (k === 'stripe') {
      bg = '#635BFF'; border = 'none';
      svg = '<svg viewBox="0 0 24 24" width="56%" height="56%" fill="#fff"><path d="M11.6 9.3c0-.8.7-1.1 1.7-1.1 1.5 0 3.3.5 4.7 1.2V5.3c-1.6-.6-3.1-.9-4.7-.9-3.8 0-6.4 2-6.4 5.3 0 5.1 7 4.3 7 6.5 0 .9-.8 1.2-1.9 1.2-1.6 0-3.7-.7-5.3-1.6v4.2c1.8.8 3.6 1.1 5.3 1.1 3.9 0 6.6-1.9 6.6-5.3 0-5.5-7-4.5-7-6.5z"/></svg>';
    } else if (k === 'postgresql' || k === 'duckdb' || k === 'mcp-sqlite') {
      bg = k === 'duckdb' ? '#FFF000' : (k === 'mcp-sqlite' ? '#0F766E' : '#336791'); border = 'none';
      var dbStroke = k === 'duckdb' ? '#18181B' : '#fff';
      svg = '<svg viewBox="0 0 24 24" width="58%" height="58%" fill="none" stroke="' + dbStroke + '" stroke-width="2"><ellipse cx="12" cy="7" rx="6.5" ry="2.6"/><path d="M5.5 7v10c0 1.4 2.9 2.6 6.5 2.6s6.5-1.2 6.5-2.6V7M5.5 12c0 1.4 2.9 2.6 6.5 2.6s6.5-1.2 6.5-2.6"/></svg>';
    } else if (k === 'hubspot') {
      bg = '#FF7A59'; border = 'none';
      svg = '<svg viewBox="0 0 24 24" width="58%" height="58%" fill="none" stroke="#fff" stroke-width="2"><circle cx="13" cy="11" r="3"/><circle cx="6.5" cy="14" r="1.5" fill="#fff"/><circle cx="18.5" cy="6.5" r="1.5" fill="#fff"/><path d="M10.5 12.2l-2.8 1.3M15.2 9l2.4-1.8"/></svg>';
    } else if (k === 'salesforce') {
      bg = '#00A1E0'; border = 'none';
      svg = '<svg viewBox="0 0 24 24" width="60%" height="60%" fill="#fff"><path d="M9.5 7.5A4.2 4.2 0 0117 9.2a3.3 3.3 0 01.7 6.5H7.2A3.6 3.6 0 017 8.7c.7-.8 1.6-1.2 2.5-1.2z"/></svg>';
    } else if (k === 'cua-driver') {
      bg = '#2563EB'; border = 'none';
      svg = '<svg viewBox="0 0 24 24" width="60%" height="60%" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="4.5" width="17" height="12" rx="2.5"/><path d="M8.5 20h7M12 16.5V20"/></svg>';
    } else if (k === 'mcp-filesystem') {
      bg = '#0284C7'; border = 'none';
      svg = '<svg viewBox="0 0 24 24" width="58%" height="58%" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 7.5a2 2 0 012-2H10l2 2h6.5a2 2 0 012 2V17a2 2 0 01-2 2h-13a2 2 0 01-2-2V7.5z"/></svg>';
    } else if (k === 'mcp-git') {
      bg = '#F05032'; border = 'none';
      svg = '<svg viewBox="0 0 24 24" width="58%" height="58%" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round"><circle cx="7.5" cy="7" r="2"/><circle cx="7.5" cy="17" r="2"/><circle cx="16.5" cy="10" r="2"/><path d="M7.5 9v6M16.5 12c0 2-3.5 2.5-9 3"/></svg>';
    } else if (k === 'mcp-fetch') {
      bg = '#0EA5E9'; border = 'none';
      svg = '<svg viewBox="0 0 24 24" width="58%" height="58%" fill="none" stroke="#fff" stroke-width="2"><circle cx="12" cy="12" r="7.5"/><path d="M4.5 12h15M12 4.5a11 11 0 010 15M12 4.5a11 11 0 000 15"/></svg>';
    } else if (k === 'aurora-theme' || k.indexOf('theme') !== -1) {
      bg = 'linear-gradient(135deg,#06B6D4,#6366F1)'; border = 'none';
      svg = '<svg viewBox="0 0 24 24" width="58%" height="58%" fill="none" stroke="#fff" stroke-width="2"><path d="M12 4.2l1.8 4.2 4.4 1.8-4.4 1.8L12 16.2l-1.8-4.2-4.4-1.8 4.4-1.8z"/></svg>';
    } else if (k === 'prompt-templates' || k.indexOf('prompt') !== -1) {
      bg = '#F59E0B'; border = 'none';
      svg = '<svg viewBox="0 0 24 24" width="58%" height="58%" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round"><rect x="6" y="4.5" width="12" height="15" rx="2"/><path d="M9.5 9.5h5M9.5 13h5M9.5 16.5h3"/></svg>';
    } else if (k === 'custom-oauth' || k === 'demo') {
      bg = '#18181B'; border = 'none';
      svg = '<svg viewBox="0 0 24 24" width="58%" height="58%" fill="none" stroke="#fff" stroke-width="1.9" stroke-linecap="round"><circle cx="8" cy="14" r="3.5"/><path d="M10.8 11.5L18.5 5M16 7.2l2 2"/></svg>';
    } else if (k === 'coding-agents' || k.indexOf('cod') !== -1 || k.indexOf('dev') !== -1) {
      bg = '#10B981'; border = 'none';
      svg = '<svg viewBox="0 0 24 24" width="58%" height="58%" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8.5 8.5L4.5 12l4 3.5M15.5 8.5l4 3.5-4 3.5M13.5 6.5l-3 11"/></svg>';
    } else {
      var cols = ['#2563EB', '#06B6D4', '#7C3AED', '#EA580C', '#059669'];
      var codeSum = 0;
      for (var ci = 0; ci < k.length; ci++) codeSum += k.charCodeAt(ci);
      bg = cols[codeSum % cols.length]; border = 'none';
      var glyphs = (label || key || 'AI').slice(0, 2).toUpperCase();
      svg = '<span style="color:#fff;font-weight:700;font-size:' + (px <= 34 ? '12' : '14') + 'px">' + esc(glyphs) + '</span>';
    }
    return '<div class="model-brand-tile' + (sizeCls ? ' ' + sizeCls : '') + '" style="width:' + px + 'px;height:' + px + 'px;border-radius:' + br + 'px;background:' + bg + ';border:' + border + '">' + svg + '</div>';
  }

  function renderProviderBrandTile(name, baseUrl, sizeCls) {
    return renderBrandLogoTile(resolveModelBrandKey(name, baseUrl, ''), name, sizeCls);
  }
`;
