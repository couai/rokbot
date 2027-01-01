import { AGENT_PLAN_BASE, AGENT_PLAN_MODELS, AGENT_PLAN_TTS, VOLCENGINE_AGENT_PLAN } from '../../kernel/provider-catalog.js';
import type { MediaProviderDescriptor, StaticVoiceItem, WebSearchProviderDescriptor } from './types.js';

const AGENT_PLAN_VOICE = 'zh_female_vv_uranus_bigtts';

export const OPENAI_STATIC_VOICES: StaticVoiceItem[] = [
  'alloy',
  'ash',
  'ballad',
  'coral',
  'echo',
  'fable',
  'nova',
  'onyx',
  'sage',
  'shimmer',
  'verse',
].map((id) => ({
  id,
  name: id.charAt(0).toUpperCase() + id.slice(1),
  languages: ['en', 'zh'],
}));

/**
 * Single source of truth for all Voice & Media providers across backend runtime,
 * admin API routes, connectivity tests, voice fetchers, and Admin UI dropdowns.
 */
export const MEDIA_PROVIDER_REGISTRY: readonly MediaProviderDescriptor[] = [
  {
    id: 'host-native',
    label: 'Host Native',
    labelZh: '内置 Host Native',
    sections: ['stt', 'tts'],
    keyOptional: true,
    builtin: true,
    defaultModels: { stt: 'whisper-1', tts: 'tts-1' },
    tts: {
      protocol: 'openai-speech',
      defaultVoice: 'alloy',
      supportsManualVoiceInput: true,
      supportsVoiceFetch: false,
      voiceFetchAdapter: 'none',
    },
    stt: { protocol: 'openai-multipart' },
  },
  {
    id: 'demo',
    label: 'Built-in Demo',
    labelZh: '内置 Demo',
    sections: ['imageGen'],
    keyOptional: true,
    builtin: true,
    defaultModels: { imageGen: 'gpt-image-1' },
    imageGen: { adapter: 'openai-images' },
  },
  {
    id: VOLCENGINE_AGENT_PLAN.id,
    label: VOLCENGINE_AGENT_PLAN.name,
    labelZh: VOLCENGINE_AGENT_PLAN.nameZh,
    sections: ['tts', 'imageGen', 'videoGen'],
    matchHosts: [AGENT_PLAN_BASE, AGENT_PLAN_TTS],
    matchIds: [VOLCENGINE_AGENT_PLAN.id],
    defaultModels: AGENT_PLAN_MODELS,
    placeholderBaseUrl: { tts: AGENT_PLAN_TTS, imageGen: AGENT_PLAN_BASE, videoGen: AGENT_PLAN_BASE },
    endpointTemplates: {
      tts: { mode: 'fixed', fixedUrl: AGENT_PLAN_TTS },
      imageGen: { mode: 'append-path', path: '/images/generations', alreadyTerminalPattern: '/images/generations$' },
      videoGen: { mode: 'append-path', path: '/contents/generations/tasks', alreadyTerminalPattern: '/contents/generations/tasks$' },
    },
    tts: {
      protocol: 'volcengine-tts',
      defaultVoice: AGENT_PLAN_VOICE,
      supportsManualVoiceInput: true,
      supportsVoiceFetch: true,
      voiceFetchAdapter: 'static',
      staticVoices: [
        { id: AGENT_PLAN_VOICE, name: 'Vivi', languages: ['zh'] },
        { id: 'zh_female_gaolengyujie_uranus_bigtts', name: '高冷御姐', languages: ['zh'] },
      ],
      voiceInputPlaceholder: AGENT_PLAN_VOICE,
      voiceInputPlaceholderZh: AGENT_PLAN_VOICE,
    },
    imageGen: { adapter: 'seedream' },
    videoGen: { adapter: 'seedance' },
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    sections: ['tts', 'stt', 'imageGen', 'videoGen'],
    matchHosts: ['openrouter.ai'],
    matchIds: ['openrouter'],
    defaultModels: {
      tts: 'resembleai/chatterbox-multilingual',
      stt: 'openai/whisper-large-v3',
      imageGen: 'google/gemini-2.5-flash-image',
      videoGen: 'bytedance/seedance-2.6-flash',
    },
    placeholderBaseUrl: {
      tts: 'https://openrouter.ai/api/v1',
      stt: 'https://openrouter.ai/api/v1',
      imageGen: 'https://openrouter.ai/api/v1',
      videoGen: 'https://openrouter.ai/api/v1',
    },
    endpointTemplates: {
      tts: { mode: 'append-path', path: '/audio/speech', alreadyTerminalPattern: '\\/(?:tts|audio\\/speech|text-to-speech)$' },
      stt: { mode: 'append-path', path: '/audio/transcriptions', alreadyTerminalPattern: '\\/(?:transcriptions|asr|listen|transcribe)$' },
      imageGen: { mode: 'append-path', path: '/chat/completions', alreadyTerminalPattern: '\\/(?:images\\/generations|responses|chat\\/completions)$' },
      videoGen: { mode: 'append-path', path: '/videos', alreadyTerminalPattern: '\\/videos$' },
    },
    probe: { strategy: 'openrouter-key-or-models', require2xx: true },
    tts: {
      protocol: 'openai-speech',
      defaultVoice: '',
      supportsManualVoiceInput: true,
      supportsVoiceFetch: true,
      voiceFetchAdapter: 'openrouter',
      voiceInputLabel: 'Default Voice (Voice ID / Reference ID)',
      voiceInputLabelZh: '当前默认音色 (Voice ID / Reference ID)',
      voiceInputPlaceholder: 'Leave empty for model default, or enter Voice ID / Reference ID',
      voiceInputPlaceholderZh: '留空使用模型默认音色，或输入 Voice ID / Reference ID',
      extraHeaders: { 'HTTP-Referer': 'https://rokbot.dev', 'X-Title': 'RokBot' },
    },
    stt: {
      protocol: 'openrouter-audio-json',
      extraHeaders: { 'HTTP-Referer': 'https://rokbot.dev', 'X-Title': 'RokBot' },
    },
    imageGen: {
      adapter: 'openrouter-images',
      stripBaseSuffixPattern: '\\/(?:chat\\/completions|images\\/generations)\\/?$',
      defaultProviderId: 'prov-openrouter-free',
      extraHeaders: { 'HTTP-Referer': 'https://rokbot.dev', 'X-Title': 'RokBot' },
    },
    videoGen: {
      adapter: 'openrouter-videos',
      defaultProviderId: 'prov-openrouter-free',
      extraHeaders: { 'HTTP-Referer': 'https://rokbot.dev', 'X-Title': 'RokBot' },
    },
  },
  {
    id: 'openai',
    label: 'OpenAI',
    sections: ['realtimeVoice', 'stt', 'tts', 'imageGen', 'videoGen'],
    defaultModels: {
      realtimeVoice: 'gpt-4o-realtime-preview',
      stt: 'whisper-1',
      tts: 'tts-1',
      imageGen: 'gpt-image-1',
      videoGen: 'sora-2',
    },
    placeholderBaseUrl: {
      realtimeVoice: 'wss://api.openai.com/v1/realtime',
      stt: 'https://api.openai.com/v1',
      tts: 'https://api.openai.com/v1',
      imageGen: 'https://api.openai.com/v1',
      videoGen: 'https://api.openai.com/v1',
    },
    endpointTemplates: {
      tts: { mode: 'append-path', path: '/audio/speech', alreadyTerminalPattern: '\\/(?:tts|audio\\/speech|text-to-speech)$' },
      stt: { mode: 'append-path', path: '/audio/transcriptions', alreadyTerminalPattern: '\\/(?:transcriptions|asr|listen|transcribe)$' },
      imageGen: { mode: 'append-path', path: '/images/generations', alreadyTerminalPattern: '\\/(?:images\\/generations|responses|chat\\/completions)$' },
      videoGen: { mode: 'append-path', path: '/videos', alreadyTerminalPattern: '\\/videos$' },
      realtimeVoice: { mode: 'websocket', path: '/realtime' },
    },
    tts: {
      protocol: 'openai-speech',
      defaultVoice: 'alloy',
      supportsManualVoiceInput: true,
      supportsVoiceFetch: true,
      voiceFetchAdapter: 'openai',
      staticVoices: OPENAI_STATIC_VOICES,
    },
    stt: { protocol: 'openai-multipart' },
    imageGen: { adapter: 'openai-images', defaultProviderId: 'admin-image-default' },
    videoGen: { adapter: 'openai-videos', defaultProviderId: 'admin-video-default' },
  },
  {
    id: 'openai-codex',
    label: 'OpenAI Codex (OAuth)',
    sections: ['stt', 'tts', 'imageGen'],
    matchOAuthIds: ['openai-codex'],
    matchIds: ['openai-codex'],
    matchHosts: ['chatgpt.com/backend-api/codex', 'chatgpt.com/backend-api'],
    defaultModels: {
      stt: 'codex-transcribe',
      tts: 'tts-1',
      imageGen: 'gpt-image-1',
    },
    endpointTemplates: {
      stt: {
        mode: 'fixed',
        fixedUrl: 'https://chatgpt.com/backend-api/transcribe',
        alreadyTerminalPattern: '\\/(?:transcriptions|asr|listen|transcribe)$',
      },
      imageGen: {
        mode: 'append-path',
        path: '/responses',
        alreadyTerminalPattern: '\\/(?:images\\/generations|responses|chat\\/completions)$',
      },
      tts: { mode: 'append-path', path: '/audio/speech', alreadyTerminalPattern: '\\/(?:tts|audio\\/speech|text-to-speech)$' },
    },
    tts: {
      protocol: 'openai-speech',
      defaultVoice: 'alloy',
      supportsManualVoiceInput: true,
      supportsVoiceFetch: false,
      voiceFetchAdapter: 'none',
    },
    stt: { protocol: 'codex-transcribe' },
    imageGen: {
      adapter: 'chatgpt-codex-images',
      defaultProviderId: 'prov-oauth-openai-codex',
    },
  },
  {
    id: 'fish',
    aliases: ['fish-audio', 'fishaudio'],
    label: 'Fish Audio',
    sections: ['tts', 'stt'],
    matchHosts: ['fish.audio'],
    matchIds: ['fish-audio', 'fishaudio'],
    defaultModels: { tts: 's3-pro-free', stt: 'asr' },
    placeholderBaseUrl: { tts: 'https://api.fish.audio/v1', stt: 'https://api.fish.audio/v1' },
    endpointTemplates: {
      tts: { mode: 'origin-path', path: '/v1/tts', alreadyTerminalPattern: '\\/(?:tts|audio\\/speech|text-to-speech)$' },
      stt: { mode: 'origin-path', path: '/v1/asr', alreadyTerminalPattern: '\\/(?:transcriptions|asr|listen|transcribe)$' },
    },
    probe: { strategy: 'origin-get', path: '/model?page_size=1', authHeader: 'bearer', require2xx: true },
    tts: {
      protocol: 'fish-tts',
      defaultVoice: '',
      supportsManualVoiceInput: true,
      supportsVoiceFetch: true,
      voiceFetchAdapter: 'fish',
      voiceInputLabel: 'Default Voice (Fish Audio reference_id)',
      voiceInputLabelZh: '当前默认音色 (Fish Audio reference_id)',
      voiceInputPlaceholder: 'Paste reference_id or pick from saved list below',
      voiceInputPlaceholderZh: '粘贴 reference_id 或从下方列表点选',
      clearRedundantVoice: true,
    },
    stt: { protocol: 'fish-asr' },
  },
  {
    id: 'elevenlabs',
    label: 'ElevenLabs',
    sections: ['tts', 'stt'],
    matchHosts: ['elevenlabs.io'],
    matchIds: ['elevenlabs'],
    defaultModels: { tts: 'eleven_multilingual_v2', stt: 'scribe_v1' },
    placeholderBaseUrl: { tts: 'https://api.elevenlabs.io/v1', stt: 'https://api.elevenlabs.io/v1' },
    endpointTemplates: {
      tts: { mode: 'append-path', path: '/text-to-speech', alreadyTerminalPattern: '\\/(?:tts|audio\\/speech|text-to-speech)$' },
      stt: { mode: 'append-path', path: '/speech-to-text', alreadyTerminalPattern: '\\/(?:speech-to-text|transcriptions|asr|listen|transcribe)$' },
    },
    probe: { strategy: 'origin-get', path: '/v1/voices', authHeader: 'xi-api-key', require2xx: true },
    tts: {
      protocol: 'elevenlabs-tts',
      defaultVoice: '21m00Tcm4TlvDq8ikWAM',
      supportsManualVoiceInput: true,
      supportsVoiceFetch: true,
      voiceFetchAdapter: 'elevenlabs',
      voiceInputLabel: 'Default Voice (ElevenLabs voice_id)',
      voiceInputLabelZh: '当前默认音色 (ElevenLabs voice_id)',
      voiceInputPlaceholder: 'Paste voice_id or pick from saved list below',
      voiceInputPlaceholderZh: '粘贴 voice_id 或从下方列表点选',
    },
    stt: { protocol: 'elevenlabs-stt' },
  },
  {
    id: 'deepgram',
    label: 'Deepgram',
    sections: ['stt', 'tts'],
    matchHosts: ['deepgram.com'],
    matchIds: ['deepgram'],
    defaultModels: { stt: 'nova-2', tts: 'aura-2-thalia-en' },
    placeholderBaseUrl: { stt: 'https://api.deepgram.com/v1', tts: 'https://api.deepgram.com/v1' },
    endpointTemplates: {
      stt: { mode: 'append-path', path: '/listen', alreadyTerminalPattern: '\\/(?:transcriptions|asr|listen|transcribe)$' },
      tts: { mode: 'append-path', path: '/speak', alreadyTerminalPattern: '\\/(?:speak|tts|audio\\/speech)$' },
    },
    stt: { protocol: 'deepgram-listen' },
    probe: { strategy: 'origin-get', path: '/v1/projects', authHeader: 'token', require2xx: true },
    tts: {
      protocol: 'deepgram-speak',
      supportsManualVoiceInput: true,
      supportsVoiceFetch: false,
      voiceFetchAdapter: 'none',
    },
  },
  {
    id: 'groq',
    label: 'Groq',
    sections: ['stt', 'tts'],
    matchHosts: ['groq.com'],
    matchIds: ['groq'],
    defaultModels: { stt: 'whisper-large-v3', tts: 'playai-tts' },
    placeholderBaseUrl: { stt: 'https://api.groq.com/openai/v1', tts: 'https://api.groq.com/openai/v1' },
    stt: { protocol: 'openai-multipart' },
    tts: {
      protocol: 'openai-speech',
      supportsManualVoiceInput: true,
      supportsVoiceFetch: false,
      voiceFetchAdapter: 'none',
    },
  },
  {
    id: 'dashscope',
    aliases: ['bailian'],
    label: 'DashScope / 百炼',
    sections: ['tts', 'stt', 'imageGen'],
    matchHosts: ['dashscope.aliyuncs.com'],
    matchIds: ['dashscope', 'bailian'],
    defaultModels: { tts: 'cosyvoice-v2', stt: 'paraformer-v2', imageGen: 'wanx2.1-t2i-turbo' },
    tts: {
      protocol: 'openai-speech',
      defaultVoice: 'longxiaochun_v2',
      supportsManualVoiceInput: true,
      supportsVoiceFetch: true,
      voiceFetchAdapter: 'static',
      staticVoices: [
        { id: 'longxiaochun_v2', name: '龙小淳 (中文女声)', languages: ['zh'] },
        { id: 'longxiaoxia_v2', name: '龙小夏 (活泼女声)', languages: ['zh'] },
        { id: 'longwan_v2', name: '龙婉 (温柔女声)', languages: ['zh'] },
        { id: 'longcheng_v2', name: '龙橙 (阳光男声)', languages: ['zh'] },
        { id: 'longhua_v2', name: '龙华 (沉稳男声)', languages: ['zh'] },
        { id: 'longshu_v2', name: '龙书 (播音男声)', languages: ['zh'] },
      ],
    },
    stt: { protocol: 'openai-multipart' },
    imageGen: { adapter: 'openai-images' },
  },
  {
    id: 'siliconflow',
    label: 'SiliconFlow',
    sections: ['tts', 'stt', 'imageGen'],
    matchHosts: ['siliconflow.cn'],
    matchIds: ['siliconflow'],
    defaultModels: { tts: 'FunAudioLLM/CosyVoice2-0.5B', stt: 'FunAudioLLM/SenseVoiceSmall', imageGen: 'black-forest-labs/FLUX.1-schnell' },
    tts: {
      protocol: 'openai-speech',
      defaultVoice: 'FunAudioLLM/CosyVoice2-0.5B:alex',
      supportsManualVoiceInput: true,
      supportsVoiceFetch: true,
      voiceFetchAdapter: 'static',
      staticVoices: [
        { id: 'FunAudioLLM/CosyVoice2-0.5B:alex', name: 'Alex (男声)', languages: ['zh', 'en'] },
        { id: 'FunAudioLLM/CosyVoice2-0.5B:benjamin', name: 'Benjamin (深沉男声)', languages: ['zh', 'en'] },
        { id: 'FunAudioLLM/CosyVoice2-0.5B:charles', name: 'Charles (磁性男声)', languages: ['zh', 'en'] },
        { id: 'FunAudioLLM/CosyVoice2-0.5B:david', name: 'David (青年男声)', languages: ['zh', 'en'] },
        { id: 'FunAudioLLM/CosyVoice2-0.5B:anna', name: 'Anna (清晰女声)', languages: ['zh', 'en'] },
        { id: 'FunAudioLLM/CosyVoice2-0.5B:bella', name: 'Bella (活泼女声)', languages: ['zh', 'en'] },
        { id: 'FunAudioLLM/CosyVoice2-0.5B:claire', name: 'Claire (温柔女声)', languages: ['zh', 'en'] },
        { id: 'FunAudioLLM/CosyVoice2-0.5B:diana', name: 'Diana (知性女声)', languages: ['zh', 'en'] },
      ],
    },
    stt: { protocol: 'openai-multipart' },
    imageGen: { adapter: 'openai-images' },
  },
  {
    id: 'edge',
    label: 'Edge TTS',
    sections: ['tts'],
    tts: {
      protocol: 'openai-speech',
      defaultVoice: 'zh-CN-XiaoxiaoNeural',
      supportsManualVoiceInput: true,
      supportsVoiceFetch: false,
      voiceFetchAdapter: 'none',
    },
  },
  {
    id: 'fal',
    label: 'Fal.ai',
    sections: ['imageGen'],
    matchHosts: ['fal.run', 'fal.ai'],
    matchIds: ['fal-ai', 'fal'],
    defaultModels: { imageGen: 'fal-ai/flux-pro/v1.1' },
    endpointTemplates: {
      imageGen: { mode: 'base-as-is' },
    },
    imageGen: { adapter: 'openai-images' },
  },
  {
    id: 'replicate',
    label: 'Replicate',
    sections: ['imageGen'],
    matchHosts: ['replicate.com'],
    matchIds: ['replicate'],
    imageGen: { adapter: 'openai-images' },
  },
  {
    id: 'custom',
    label: 'Custom (OpenAI-compatible)',
    labelZh: '自定义 (OpenAI 兼容)',
    sections: ['realtimeVoice', 'stt', 'tts', 'imageGen', 'videoGen'],
    tts: {
      protocol: 'openai-speech',
      supportsManualVoiceInput: true,
      supportsVoiceFetch: true,
      voiceFetchAdapter: 'openai-custom',
      voiceInputLabel: 'Default Voice (Voice ID)',
      voiceInputLabelZh: '当前默认音色 (Voice ID)',
      voiceInputPlaceholder: 'Enter Voice ID / Reference ID or pick from saved list',
      voiceInputPlaceholderZh: '输入自定义 Voice ID / Reference ID，或从下方列表点选',
    },
    stt: { protocol: 'openai-multipart' },
    imageGen: { adapter: 'openai-images' },
    videoGen: { adapter: 'openai-videos' },
  },
];

export const WEB_SEARCH_PROVIDER_REGISTRY: readonly WebSearchProviderDescriptor[] = [
  {
    id: 'deepseek-tools',
    adapter: 'deepseek-tools',
    label: 'DeepSeek Tools',
    defaultBaseUrl: 'https://api.deepseek.com',
    stripSuffixPattern: '\\/(?:v1\\/tools\\/search|tools\\/search|responses|messages|search)\\/?$',
    supportsFetch: true,
    probe: { strategy: 'origin-get', path: '/models', authHeader: 'bearer', require2xx: true },
  },
  {
    id: 'responses-search',
    adapter: 'responses-search',
    label: 'Responses Search (OpenAI / Proxy)',
    needsBaseUrl: true,
    stripSuffixPattern: '\\/(?:v1\\/tools\\/search|tools\\/search|responses|messages|search)\\/?$',
  },
  {
    id: 'tavily',
    adapter: 'tavily',
    label: 'Tavily',
    defaultBaseUrl: 'https://api.tavily.com',
    stripSuffixPattern: '\\/(?:v1\\/tools\\/search|tools\\/search|responses|messages|search)\\/?$',
  },
  {
    id: 'brave',
    adapter: 'brave',
    label: 'Brave Search',
    defaultBaseUrl: 'https://api.search.brave.com/res/v1/web/search',
  },
  {
    id: 'serper',
    adapter: 'serper',
    label: 'Serper',
    defaultBaseUrl: 'https://google.serper.dev/search',
  },
  {
    id: 'exa',
    adapter: 'exa',
    label: 'Exa',
    defaultBaseUrl: 'https://api.exa.ai',
    stripSuffixPattern: '\\/(?:v1\\/tools\\/search|tools\\/search|responses|messages|search)\\/?$',
  },
  {
    id: 'duckduckgo',
    adapter: 'duckduckgo',
    label: 'DuckDuckGo',
    defaultBaseUrl: 'https://api.duckduckgo.com',
    keyOptional: true,
  },
  {
    id: 'anthropic-tools',
    adapter: 'anthropic-tools',
    label: 'Anthropic Tools Search',
    needsBaseUrl: true,
    stripSuffixPattern: '\\/(?:v1\\/tools\\/search|tools\\/search|responses|messages|search)\\/?$',
  },
  {
    id: 'http-json',
    aliases: ['custom'],
    adapter: 'http-json',
    label: 'Custom (HTTP JSON)',
    needsBaseUrl: true,
    stripSuffixPattern: '\\/(?:v1\\/tools\\/search|tools\\/search|responses|messages|search)\\/?$',
    supportsFetch: true,
  },
];

export const SUPPORTED_WEB_SEARCH_ADAPTERS = new Set<string>(
  WEB_SEARCH_PROVIDER_REGISTRY.map((p) => p.adapter),
);

export const KEY_OPTIONAL_MEDIA_PROVIDERS = new Set<string>([
  '',
  'local',
  'ollama',
  'none',
  'builtin',
  ...MEDIA_PROVIDER_REGISTRY.filter((p) => p.keyOptional).map((p) => p.id),
  ...WEB_SEARCH_PROVIDER_REGISTRY.filter((p) => p.keyOptional).map((p) => p.id),
]);

const DESCRIPTOR_BY_ID = new Map<string, MediaProviderDescriptor>();
for (const desc of MEDIA_PROVIDER_REGISTRY) {
  DESCRIPTOR_BY_ID.set(desc.id.toLowerCase(), desc);
  for (const alias of desc.aliases ?? []) {
    DESCRIPTOR_BY_ID.set(alias.toLowerCase(), desc);
  }
}

const WS_DESCRIPTOR_BY_ID = new Map<string, WebSearchProviderDescriptor>();
for (const ws of WEB_SEARCH_PROVIDER_REGISTRY) {
  WS_DESCRIPTOR_BY_ID.set(ws.id.toLowerCase(), ws);
  WS_DESCRIPTOR_BY_ID.set(ws.adapter.toLowerCase(), ws);
  for (const alias of ws.aliases ?? []) {
    WS_DESCRIPTOR_BY_ID.set(alias.toLowerCase(), ws);
  }
}

export function getMediaProviderDescriptor(providerId?: string): MediaProviderDescriptor | undefined {
  const key = (providerId || '').trim().toLowerCase();
  if (!key) return undefined;
  return DESCRIPTOR_BY_ID.get(key);
}

export function getWebSearchProviderDescriptor(providerOrAdapter?: string): WebSearchProviderDescriptor | undefined {
  const key = (providerOrAdapter || '').trim().toLowerCase();
  if (!key) return undefined;
  return WS_DESCRIPTOR_BY_ID.get(key);
}
