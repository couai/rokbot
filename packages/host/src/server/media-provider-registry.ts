import type { FetchLike } from '../kernel/providers/types.js';

export const MEDIA_SECTION_KEYS = [
  'realtimeVoice',
  'stt',
  'tts',
  'imageGen',
  'videoGen',
  'webSearch',
] as const;

export type MediaSectionKey = (typeof MEDIA_SECTION_KEYS)[number];

export interface EndpointTemplate {
  mode: 'append-path' | 'origin-path' | 'fixed' | 'base-as-is' | 'websocket';
  path?: string;
  alreadyTerminalPattern?: string;
  fixedUrl?: string;
}

export interface MediaProbeConfig {
  strategy: 'openrouter-key-or-models' | 'origin-get' | 'models-get' | 'head-or-get';
  path?: string;
  authHeader?: 'bearer' | 'xi-api-key';
  require2xx?: boolean;
}

export type TtsProtocol = 'openai-speech' | 'fish-tts' | 'elevenlabs-tts';
export type SttProtocol =
  | 'openai-multipart'
  | 'fish-asr'
  | 'elevenlabs-stt'
  | 'deepgram-listen'
  | 'openrouter-audio-json'
  | 'codex-transcribe';

export type VoiceFetchAdapterKind =
  | 'fish'
  | 'elevenlabs'
  | 'openrouter'
  | 'openai'
  | 'openai-custom'
  | 'static'
  | 'none';

export interface StaticVoiceItem {
  id: string;
  name: string;
  languages?: string[];
}

export interface MediaProviderDescriptor {
  id: string;
  aliases?: string[];
  label: string;
  labelZh?: string;
  sections: Array<Exclude<MediaSectionKey, 'webSearch'>>;
  matchHosts?: string[];
  matchIds?: string[];
  matchOAuthIds?: string[];
  keyOptional?: boolean;
  builtin?: boolean;
  defaultModels?: Partial<Record<Exclude<MediaSectionKey, 'webSearch'>, string>>;
  placeholderBaseUrl?: Partial<Record<Exclude<MediaSectionKey, 'webSearch'>, string>>;
  endpointTemplates?: Partial<Record<Exclude<MediaSectionKey, 'webSearch'>, EndpointTemplate>>;
  probe?: MediaProbeConfig;
  tts?: {
    protocol: TtsProtocol;
    defaultVoice?: string;
    supportsManualVoiceInput: boolean;
    supportsVoiceFetch: boolean;
    voiceFetchAdapter: VoiceFetchAdapterKind;
    staticVoices?: StaticVoiceItem[];
    voiceInputLabel?: string;
    voiceInputLabelZh?: string;
    voiceInputPlaceholder?: string;
    voiceInputPlaceholderZh?: string;
    clearRedundantVoice?: boolean;
    extraHeaders?: Record<string, string>;
  };
  stt?: {
    protocol: SttProtocol;
    extraHeaders?: Record<string, string>;
  };
  imageGen?: {
    adapter: 'openai-images' | 'openrouter-images' | 'chatgpt-codex-images';
    stripBaseSuffixPattern?: string;
    defaultProviderId?: string;
    extraHeaders?: Record<string, string>;
  };
  videoGen?: {
    adapter: 'openai-videos' | 'openrouter-videos';
    defaultProviderId?: string;
    extraHeaders?: Record<string, string>;
  };
}

export interface WebSearchProviderDescriptor {
  id: string;
  aliases?: string[];
  adapter: string;
  label: string;
  defaultBaseUrl?: string;
  needsBaseUrl?: boolean;
  keyOptional?: boolean;
  stripSuffixPattern?: string;
  supportsFetch?: boolean;
  probe?: MediaProbeConfig;
}

const OPENAI_STATIC_VOICES: StaticVoiceItem[] = [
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
    tts: {
      protocol: 'openai-speech',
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

export function getSupportedImageAdapters(): Set<string> {
  const set = new Set<string>();
  for (const desc of MEDIA_PROVIDER_REGISTRY) {
    if (desc.imageGen?.adapter) set.add(desc.imageGen.adapter);
  }
  return set;
}

export function getOriginOrCleanBase(cleanBase: string): string {
  try {
    return new URL(cleanBase).origin;
  } catch {
    return cleanBase.replace(/\/v1$/i, '');
  }
}

export function detectMediaProviderKind(
  baseUrl: string,
  oauthProviderId?: string,
  providerId?: string,
): string {
  const base = (baseUrl || '').toLowerCase();
  const oid = (oauthProviderId || '').toLowerCase();
  const pid = (providerId || '').toLowerCase();

  if (oid) {
    for (const desc of MEDIA_PROVIDER_REGISTRY) {
      if (desc.matchOAuthIds?.some((x) => oid === x.toLowerCase())) {
        return desc.id;
      }
    }
  }
  for (const desc of MEDIA_PROVIDER_REGISTRY) {
    if (desc.matchHosts?.some((h) => base.includes(h.toLowerCase()))) {
      return desc.id;
    }
    if (pid && desc.matchIds?.some((m) => pid.includes(m.toLowerCase()))) {
      return desc.id;
    }
  }
  return 'openai';
}

/**
 * Resolve the effective provider ID with explicit-first semantics:
 * an explicitly configured provider (including 'custom') takes precedence over URL sniffing.
 * URL/ID matching is only used as a fallback when no explicit provider is specified.
 */
export function resolveMediaProviderId(
  explicitProvider?: string,
  baseOrEndpoint?: string,
  oauthProviderId?: string,
  providerId?: string,
  model?: string,
): string {
  const explicit = (explicitProvider || '').trim().toLowerCase();
  if (explicit) {
    const desc = getMediaProviderDescriptor(explicit);
    if (desc) return desc.id;
    return explicit;
  }
  if ((model || '').trim().toLowerCase() === 'codex-transcribe') {
    return 'openai-codex';
  }
  return detectMediaProviderKind(baseOrEndpoint || '', oauthProviderId, providerId);
}

export function deriveMediaEndpointForProvider(
  kind: MediaSectionKey,
  providerKind: string,
  cleanBase: string,
): { baseUrl: string; endpoint: string; url?: string } {
  if (kind === 'webSearch') {
    return { baseUrl: cleanBase, endpoint: cleanBase };
  }
  const desc = getMediaProviderDescriptor(providerKind) ?? getMediaProviderDescriptor('openai')!;
  const tpl =
    desc.endpointTemplates?.[kind] ??
    getMediaProviderDescriptor('openai')?.endpointTemplates?.[kind];
  if (!tpl) {
    return { baseUrl: cleanBase, endpoint: cleanBase };
  }
  if (tpl.alreadyTerminalPattern && new RegExp(tpl.alreadyTerminalPattern, 'i').test(cleanBase)) {
    return { baseUrl: cleanBase, endpoint: cleanBase };
  }
  if (tpl.mode === 'fixed' && tpl.fixedUrl) {
    return { baseUrl: cleanBase, endpoint: tpl.fixedUrl };
  }
  if (tpl.mode === 'origin-path') {
    const origin = getOriginOrCleanBase(cleanBase);
    return { baseUrl: cleanBase, endpoint: `${origin}${tpl.path || ''}` };
  }
  if (tpl.mode === 'websocket') {
    const wsBase = cleanBase.replace(/^https:\/\//i, 'wss://').replace(/^http:\/\//i, 'ws://');
    const suffix = tpl.path || '/realtime';
    const wsUrl = wsBase.endsWith(suffix) ? wsBase : `${wsBase}${suffix}`;
    return { baseUrl: wsUrl, endpoint: wsUrl, url: wsUrl };
  }
  if (tpl.mode === 'base-as-is') {
    return { baseUrl: cleanBase, endpoint: cleanBase };
  }
  return { baseUrl: cleanBase, endpoint: `${cleanBase}${tpl.path || ''}` };
}

export function resolveImageProviderEntry(conn: Record<string, unknown>): {
  providerId: string;
  providerKind: string;
  adapter: string;
  baseUrl: string;
  defaultModel: string;
  extraHeaders?: Record<string, string>;
} {
  const rawEndpoint = typeof conn.endpoint === 'string' ? conn.endpoint.trim() : '';
  const rawBase = typeof conn.baseUrl === 'string' ? conn.baseUrl.trim() : '';
  const explicitProv = typeof conn.provider === 'string' ? conn.provider.trim().toLowerCase() : '';
  const rawProvId = typeof conn.providerId === 'string' ? conn.providerId.trim() : '';
  const rawOAuthId = typeof conn.oauthAccountId === 'string' ? conn.oauthAccountId.trim() : '';
  const rawApiKey = typeof conn.apiKey === 'string' ? conn.apiKey.trim() : '';
  if (
    (explicitProv === 'demo' || !explicitProv) &&
    !rawBase &&
    !rawEndpoint &&
    !rawProvId &&
    !rawOAuthId &&
    !rawApiKey
  ) {
    return {
      providerId: 'demo',
      providerKind: 'demo',
      adapter: 'openai-images',
      baseUrl: '',
      defaultModel: 'gpt-image-1',
    };
  }
  const providerKind = resolveMediaProviderId(
    explicitProv && explicitProv !== 'demo' ? explicitProv : '',
    rawBase || rawEndpoint,
    undefined,
    rawProvId || undefined,
  );
  const desc = getMediaProviderDescriptor(providerKind) ?? getMediaProviderDescriptor('openai')!;
  const imgSpec = desc.imageGen ?? { adapter: 'openai-images', defaultProviderId: 'admin-image-default' };
  const stripRe = imgSpec.stripBaseSuffixPattern
    ? new RegExp(imgSpec.stripBaseSuffixPattern, 'i')
    : /\/(images\/generations|responses)\/?$/i;
  const cleanedRaw = (rawBase || rawEndpoint.replace(/\/(images\/generations|responses)\/?$/i, ''))
    .replace(stripRe, '')
    .replace(/\/+$/, '');
  const baseUrl =
    cleanedRaw ||
    (desc.id === 'openai-codex'
      ? 'https://chatgpt.com/backend-api/codex'
      : desc.placeholderBaseUrl?.imageGen || '');
  return {
    providerId:
      (typeof conn.providerId === 'string' && conn.providerId.trim()) ||
      imgSpec.defaultProviderId ||
      'admin-image-default',
    providerKind: desc.id,
    adapter: imgSpec.adapter,
    baseUrl,
    defaultModel: desc.defaultModels?.imageGen || 'gpt-image-1',
    ...(imgSpec.extraHeaders ? { extraHeaders: imgSpec.extraHeaders } : {}),
  };
}

export function resolveVideoProviderEntry(conn: Record<string, unknown>): {
  providerId: string;
  providerKind: string;
  adapter: string;
  baseUrl: string;
  defaultModel: string;
  extraHeaders?: Record<string, string>;
} {
  const rawEndpoint = typeof conn.endpoint === 'string' ? conn.endpoint.trim() : '';
  const rawBase = typeof conn.baseUrl === 'string' ? conn.baseUrl.trim() : '';
  const explicitProv = typeof conn.provider === 'string' ? conn.provider.trim().toLowerCase() : '';
  const providerKind = resolveMediaProviderId(
    explicitProv,
    rawBase || rawEndpoint,
    undefined,
    typeof conn.providerId === 'string' ? conn.providerId : undefined,
  );
  const desc = getMediaProviderDescriptor(providerKind) ?? getMediaProviderDescriptor('openai')!;
  const vidSpec = desc.videoGen ?? { adapter: 'openai-videos', defaultProviderId: 'admin-video-default' };
  const cleanedRaw = (rawBase || rawEndpoint).replace(/\/videos\/?$/i, '').replace(/\/+$/, '');
  const baseUrl = cleanedRaw || desc.placeholderBaseUrl?.videoGen || '';
  return {
    providerId:
      (typeof conn.providerId === 'string' && conn.providerId.trim()) ||
      vidSpec.defaultProviderId ||
      'admin-video-default',
    providerKind: desc.id,
    adapter: vidSpec.adapter,
    baseUrl,
    defaultModel: desc.defaultModels?.videoGen || 'bytedance/seedance-2.6-flash',
    ...(vidSpec.extraHeaders ? { extraHeaders: vidSpec.extraHeaders } : {}),
  };
}

export function normalizeWebSearchBaseUrl(adapter: string, rawBase: string): string {
  const desc = getWebSearchProviderDescriptor(adapter);
  const trimmed = (rawBase || desc?.defaultBaseUrl || '').trim();
  if (!trimmed) return '';
  if (desc?.stripSuffixPattern) {
    return trimmed.replace(new RegExp(desc.stripSuffixPattern, 'i'), '').replace(/\/+$/, '');
  }
  return trimmed.replace(/\/+$/, '');
}

export interface FetchedVoiceItem {
  id: string;
  referenceId?: string;
  voice?: string;
  name: string;
  description?: string;
  languages?: string[];
  tags?: string[];
  author?: string;
  isSelf?: boolean;
  provider: string;
  previewUrl?: string;
}

export interface FetchVoicesForProviderResult {
  provider: string;
  voices: FetchedVoiceItem[];
  supportsVoiceFetch: boolean;
  supportsManualInput: boolean;
  manualReason?: string;
}

function mapStaticVoices(list: StaticVoiceItem[], providerId: string): FetchedVoiceItem[] {
  return list.map((v) => ({
    id: v.id,
    referenceId: v.id,
    voice: v.id,
    name: v.name,
    ...(v.languages ? { languages: v.languages } : {}),
    provider: providerId,
  }));
}

export async function fetchVoicesForProvider(opts: {
  providerKind: string;
  baseUrl: string;
  apiKey: string;
  model?: string;
  syncedSupportedVoices?: string[];
  scope?: 'all' | 'self' | 'popular';
  query?: string;
  language?: string;
  sortBy?: 'score' | 'task_count';
  pageSize?: number;
  fetchImpl: FetchLike;
}): Promise<FetchVoicesForProviderResult> {
  const desc = getMediaProviderDescriptor(opts.providerKind);
  const providerId = desc?.id ?? (opts.providerKind || 'custom');
  const ttsMeta = desc?.tts;
  const adapter = ttsMeta?.voiceFetchAdapter ?? 'openai-custom';
  const scope = opts.scope ?? 'all';
  const query = (opts.query ?? '').trim();
  const language = (opts.language ?? '').trim();
  const sortBy = opts.sortBy ?? 'task_count';
  const pageSize = Math.max(1, Math.min(50, opts.pageSize ?? 24));
  const cleanBase = (opts.baseUrl || '').replace(/\/+$/, '');

  if (adapter === 'fish') {
    const origin = getOriginOrCleanBase(cleanBase || 'https://api.fish.audio/v1');
    if (!opts.apiKey) {
      throw new Error('Fish Audio API Key is required to fetch voices');
    }
    const mapFishItem = (item: Record<string, unknown>, isSelf: boolean): FetchedVoiceItem | null => {
      const id = String(item._id || item.id || '').trim();
      if (!id) return null;
      const name = String(item.title || item.name || id).trim();
      const languages = Array.isArray(item.languages) ? item.languages.map(String).filter(Boolean) : [];
      const tags = Array.isArray(item.tags) ? item.tags.map(String).filter(Boolean).slice(0, 6) : [];
      const authorObj = item.author && typeof item.author === 'object' ? (item.author as Record<string, unknown>) : null;
      const samples = Array.isArray(item.samples) ? (item.samples as Array<Record<string, unknown>>) : [];
      const previewUrl = samples.find((s) => typeof s?.audio === 'string' && s.audio)?.audio as string | undefined;
      return {
        id,
        referenceId: id,
        voice: id,
        name,
        ...(typeof item.description === 'string' && item.description.trim()
          ? { description: item.description.trim().slice(0, 120) }
          : {}),
        ...(languages.length > 0 ? { languages } : {}),
        ...(tags.length > 0 ? { tags } : {}),
        ...(authorObj && typeof authorObj.nickname === 'string' ? { author: authorObj.nickname } : {}),
        isSelf,
        provider: providerId,
        ...(previewUrl ? { previewUrl } : {}),
      };
    };

    const fetchFishList = async (selfOnly: boolean): Promise<FetchedVoiceItem[]> => {
      const u = new URL(`${origin}/model`);
      u.searchParams.set('page_number', '1');
      u.searchParams.set('page_size', String(pageSize));
      if (selfOnly) u.searchParams.set('self', 'true');
      else u.searchParams.set('sort_by', sortBy);
      if (query) u.searchParams.set('title', query);
      if (language) u.searchParams.set('language', language);
      const resp = await opts.fetchImpl(u.toString(), {
        method: 'GET',
        headers: { Authorization: `Bearer ${opts.apiKey}`, Accept: 'application/json' },
      });
      if (!resp.ok) {
        throw new Error(`Fish Audio voice list failed (HTTP ${resp.status})`);
      }
      const json = (await resp.json()) as { items?: Array<Record<string, unknown>> } | Array<Record<string, unknown>>;
      const rawItems = Array.isArray(json) ? json : Array.isArray(json.items) ? json.items : [];
      const out: FetchedVoiceItem[] = [];
      for (const it of rawItems) {
        const mapped = mapFishItem(it, selfOnly);
        if (mapped) out.push(mapped);
      }
      return out;
    };

    const voices: FetchedVoiceItem[] = [];
    const seen = new Set<string>();
    const pushUnique = (list: FetchedVoiceItem[]) => {
      for (const v of list) {
        if (!seen.has(v.id)) {
          seen.add(v.id);
          voices.push(v);
        }
      }
    };
    if (scope === 'self') {
      pushUnique(await fetchFishList(true));
    } else if (scope === 'popular') {
      pushUnique(await fetchFishList(false));
    } else {
      const [selfRes, pubRes] = await Promise.allSettled([fetchFishList(true), fetchFishList(false)]);
      if (selfRes.status === 'fulfilled') pushUnique(selfRes.value);
      if (pubRes.status === 'fulfilled') pushUnique(pubRes.value);
      if (selfRes.status === 'rejected' && pubRes.status === 'rejected') {
        throw selfRes.reason;
      }
    }
    return {
      provider: providerId,
      voices,
      supportsVoiceFetch: true,
      supportsManualInput: true,
    };
  }

  if (adapter === 'elevenlabs') {
    const origin = getOriginOrCleanBase(cleanBase || 'https://api.elevenlabs.io/v1');
    if (!opts.apiKey) {
      throw new Error('ElevenLabs API Key is required to fetch voices');
    }
    const resp = await opts.fetchImpl(`${origin}/v1/voices`, {
      method: 'GET',
      headers: { 'xi-api-key': opts.apiKey, Accept: 'application/json' },
    });
    if (!resp.ok) {
      throw new Error(`ElevenLabs voices failed (HTTP ${resp.status})`);
    }
    const json = (await resp.json()) as { voices?: Array<Record<string, unknown>> };
    const raw = Array.isArray(json.voices) ? json.voices : [];
    const qLow = query.toLowerCase();
    const voices = raw
      .map((v): FetchedVoiceItem | null => {
        const id = String(v.voice_id || '').trim();
        if (!id) return null;
        const name = String(v.name || id).trim();
        if (qLow && !name.toLowerCase().includes(qLow) && !id.toLowerCase().includes(qLow)) return null;
        const labels = v.labels && typeof v.labels === 'object' ? (v.labels as Record<string, unknown>) : {};
        const tags = Object.values(labels).map(String).filter(Boolean).slice(0, 4);
        return {
          id,
          referenceId: id,
          voice: id,
          name,
          ...(tags.length > 0 ? { tags } : {}),
          ...(typeof v.preview_url === 'string' && v.preview_url ? { previewUrl: v.preview_url } : {}),
          provider: providerId,
        };
      })
      .filter((x): x is FetchedVoiceItem => Boolean(x))
      .slice(0, pageSize);
    return {
      provider: providerId,
      voices,
      supportsVoiceFetch: true,
      supportsManualInput: true,
    };
  }

  if (adapter === 'static') {
    const qLow = query.toLowerCase();
    const filtered = (ttsMeta?.staticVoices ?? []).filter(
      (v) => !qLow || v.id.toLowerCase().includes(qLow) || v.name.toLowerCase().includes(qLow),
    );
    return {
      provider: providerId,
      voices: mapStaticVoices(filtered.slice(0, pageSize), providerId),
      supportsVoiceFetch: true,
      supportsManualInput: true,
    };
  }

  if (adapter === 'openrouter') {
    const targetModel = (opts.model || '').trim();
    let rawVoiceIds: string[] = [];
    if (Array.isArray(opts.syncedSupportedVoices) && opts.syncedSupportedVoices.length > 0) {
      rawVoiceIds = opts.syncedSupportedVoices;
    } else {
      try {
        const speechModelsUrl = cleanBase
          ? `${cleanBase.replace(/\/audio\/speech\/?$/i, '')}/audio/speech/models`
          : 'https://openrouter.ai/api/v1/audio/speech/models';
        const r = await opts.fetchImpl(speechModelsUrl, {
          method: 'GET',
          headers: { Accept: 'application/json', ...(opts.apiKey ? { Authorization: `Bearer ${opts.apiKey}` } : {}) },
          signal: AbortSignal.timeout(8_000),
        });
        if (r.ok) {
          const j = (await r.json()) as { data?: Array<Record<string, unknown>> };
          const arr = Array.isArray(j.data) ? j.data : [];
          const match = targetModel ? arr.find((m) => String(m.id || '') === targetModel) : arr[0];
          if (match) {
            const om = Array.isArray(match.output_modalities)
              ? (match.output_modalities as Array<Record<string, unknown>>)
              : [];
            const speechOm = om.find((x) => x?.type === 'speech');
            const sp = speechOm?.supported_parameters as { voice?: { type?: unknown; values?: unknown } } | undefined;
            if (Array.isArray(sp?.voice?.values) && sp.voice.values.length > 0) {
              rawVoiceIds = sp.voice.values.map(String).filter(Boolean);
            } else if (Array.isArray(match.supported_voices) && match.supported_voices.length > 0) {
              rawVoiceIds = match.supported_voices.map(String).filter(Boolean);
            }
          }
        }
      } catch {
        // metadata fetch unavailable -> fall back to manual input
      }
    }

    if (rawVoiceIds.length === 0) {
      return {
        provider: providerId,
        voices: [],
        supportsVoiceFetch: true,
        supportsManualInput: true,
        manualReason: 'model_uses_custom_voice_id',
      };
    }

    const qLow = query.toLowerCase();
    const voices = rawVoiceIds
      .filter((vid) => !qLow || vid.toLowerCase().includes(qLow))
      .slice(0, pageSize)
      .map((vid) => ({
        id: vid,
        referenceId: vid,
        voice: vid,
        name: vid.charAt(0).toUpperCase() + vid.slice(1).replace(/_/g, ' '),
        ...(language ? { languages: [language] } : {}),
        provider: providerId,
      }));
    return {
      provider: providerId,
      voices,
      supportsVoiceFetch: true,
      supportsManualInput: true,
    };
  }

  if (adapter === 'openai' || adapter === 'openai-custom') {
    const isOfficialOpenAi =
      providerId === 'openai' && (!cleanBase || /api\.openai\.com/i.test(cleanBase));
    if (cleanBase) {
      const voicesUrl = /\/audio\/voices\/?$/i.test(cleanBase)
        ? cleanBase
        : `${cleanBase.replace(/\/audio\/speech\/?$/i, '')}/audio/voices`;
      try {
        const resp = await opts.fetchImpl(voicesUrl, {
          method: 'GET',
          headers: {
            Accept: 'application/json',
            ...(opts.apiKey ? { Authorization: `Bearer ${opts.apiKey}` } : {}),
          },
          signal: AbortSignal.timeout(5_000),
        });
        if (resp.ok) {
          const json = (await resp.json()) as {
            voices?: Array<Record<string, unknown> | string>;
            data?: Array<Record<string, unknown> | string>;
          };
          const raw = Array.isArray(json.voices) ? json.voices : Array.isArray(json.data) ? json.data : [];
          const mapped = raw
            .map((v): FetchedVoiceItem | null => {
              if (typeof v === 'string' && v.trim()) {
                const id = v.trim();
                return { id, referenceId: id, voice: id, name: id, provider: providerId };
              }
              if (v && typeof v === 'object') {
                const id = String(v.id || v.voice_id || v.voice || v.name || '').trim();
                if (!id) return null;
                return {
                  id,
                  referenceId: id,
                  voice: id,
                  name: String(v.name || v.title || id).trim(),
                  ...(typeof v.preview_url === 'string' ? { previewUrl: v.preview_url } : {}),
                  provider: providerId,
                };
              }
              return null;
            })
            .filter((x): x is FetchedVoiceItem => Boolean(x));
          if (mapped.length > 0) {
            const qLow = query.toLowerCase();
            return {
              provider: providerId,
              voices: mapped.filter((v) => !qLow || v.id.toLowerCase().includes(qLow) || v.name.toLowerCase().includes(qLow)).slice(0, pageSize),
              supportsVoiceFetch: true,
              supportsManualInput: true,
            };
          }
        }
      } catch {
        // fall through
      }
    }

    if (isOfficialOpenAi) {
      const qLow = query.toLowerCase();
      const filtered = OPENAI_STATIC_VOICES.filter(
        (v) => !qLow || v.id.toLowerCase().includes(qLow) || v.name.toLowerCase().includes(qLow),
      );
      return {
        provider: providerId,
        voices: mapStaticVoices(filtered.slice(0, pageSize), providerId),
        supportsVoiceFetch: true,
        supportsManualInput: true,
      };
    }

    return {
      provider: providerId,
      voices: [],
      supportsVoiceFetch: false,
      supportsManualInput: true,
      manualReason: 'manual_voice_id',
    };
  }

  return {
    provider: providerId,
    voices: [],
    supportsVoiceFetch: false,
    supportsManualInput: true,
    manualReason: 'manual_voice_id',
  };
}

export interface MediaShortcutBinding {
  section: MediaSectionKey;
  model: string;
  voice?: string;
  endpoint?: string;
  language?: string;
  size?: string;
  resolution?: string;
  aspectRatio?: string;
  duration?: number;
}

export interface MediaShortcutQuickAction {
  id: 'fetch-voices';
  label: string;
  labelZh: string;
  section: MediaSectionKey;
  autoRunOnSetup?: boolean;
}

export interface MediaShortcutPreset {
  id: string;
  catalogPresetId: string;
  providerKind: string;
  name: string;
  nameZh: string;
  iconKey: string;
  badge?: string;
  badgeZh?: string;
  description: string;
  descriptionZh: string;
  requiresKey: boolean;
  baseUrl: string;
  extraEndpoints?: Record<string, string>;
  docsUrl?: string;
  bindings: MediaShortcutBinding[];
  quickActions?: MediaShortcutQuickAction[];
}

export const MEDIA_SECTION_EXTRA_ENDPOINT_KEY: Record<MediaSectionKey, string> = {
  realtimeVoice: 'realtime',
  stt: 'stt',
  tts: 'tts',
  imageGen: 'image',
  videoGen: 'video',
  webSearch: 'webSearch',
};

export const MEDIA_SHORTCUT_PRESETS: readonly MediaShortcutPreset[] = [
  {
    id: 'fish-audio',
    catalogPresetId: 'fish-audio',
    providerKind: 'fish',
    name: 'Fish Audio',
    nameZh: 'Fish Audio',
    iconKey: 'fishaudio',
    badge: 'TTS + STT + Voice Library',
    badgeZh: '免费 TTS / 音色库',
    description: 'Auto-fill Fish Audio baseUrl, /v1/tts & /v1/asr endpoints, s3-pro-free & one-click voice library sync.',
    descriptionZh: '一键填好 Fish Audio baseUrl、TTS/ASR 端点与默认模型，并支持直接拉取音色库。',
    requiresKey: true,
    baseUrl: 'https://api.fish.audio/v1',
    extraEndpoints: {
      tts: 'https://api.fish.audio/v1/tts',
      stt: 'https://api.fish.audio/v1/asr',
    },
    docsUrl: 'https://fish.audio/app/api-keys/',
    bindings: [
      { section: 'tts', model: 's3-pro-free', endpoint: 'https://api.fish.audio/v1/tts' },
      { section: 'stt', model: 'asr', endpoint: 'https://api.fish.audio/v1/asr', language: 'auto' },
    ],
    quickActions: [
      { id: 'fetch-voices', label: 'Fetch Voice Library', labelZh: '一键拉取音色库', section: 'tts', autoRunOnSetup: true },
    ],
  },
  {
    id: 'openrouter-free',
    catalogPresetId: 'openrouter-free',
    providerKind: 'openrouter',
    name: 'OpenRouter',
    nameZh: 'OpenRouter',
    iconKey: 'openrouter',
    badge: 'TTS / STT / Image / Video',
    badgeZh: '全模态聚合 (:free)',
    description: 'Unified OpenRouter provider bound to Fish Audio / OpenAI TTS, Whisper STT, Image & Video models.',
    descriptionZh: '一键接入 OpenRouter 统一供应商并绑定 TTS (fish-audio/s3-pro:free)、STT、生图与视频生成。',
    requiresKey: true,
    baseUrl: 'https://openrouter.ai/api/v1',
    extraEndpoints: {
      openai: 'https://openrouter.ai/api/v1',
      anthropic: 'https://openrouter.ai/api',
      tts: 'https://openrouter.ai/api/v1/audio/speech',
      stt: 'https://openrouter.ai/api/v1/audio/transcriptions',
      image: 'https://openrouter.ai/api/v1/chat/completions',
      video: 'https://openrouter.ai/api/v1/videos',
    },
    docsUrl: 'https://openrouter.ai/keys',
    bindings: [
      { section: 'tts', model: 'fish-audio/s3-pro:free', endpoint: 'https://openrouter.ai/api/v1/audio/speech' },
      { section: 'stt', model: 'openai/whisper-large-v3', endpoint: 'https://openrouter.ai/api/v1/audio/transcriptions', language: 'auto' },
      { section: 'imageGen', model: 'google/gemini-2.5-flash-image', endpoint: 'https://openrouter.ai/api/v1/chat/completions', size: '1024x1024' },
      { section: 'videoGen', model: 'bytedance/seedance-2.6-flash', endpoint: 'https://openrouter.ai/api/v1/videos', resolution: '720p', aspectRatio: '16:9', duration: 5 },
    ],
    quickActions: [
      { id: 'fetch-voices', label: 'Fetch Model Voices', labelZh: '获取模型音色', section: 'tts', autoRunOnSetup: false },
    ],
  },
  {
    id: 'openai-official',
    catalogPresetId: 'openai-official',
    providerKind: 'openai',
    name: 'OpenAI',
    nameZh: 'OpenAI',
    iconKey: 'openai',
    badge: 'TTS / STT / Image / Realtime',
    badgeZh: '官方全模态',
    description: 'Official OpenAI API for TTS, Whisper STT, GPT Image 1 & Realtime Voice.',
    descriptionZh: '一键配置 OpenAI 官方语音合成、Whisper 识别、GPT Image 与实时语音。',
    requiresKey: true,
    baseUrl: 'https://api.openai.com/v1',
    extraEndpoints: {
      tts: 'https://api.openai.com/v1/audio/speech',
      stt: 'https://api.openai.com/v1/audio/transcriptions',
      image: 'https://api.openai.com/v1/images/generations',
      realtime: 'wss://api.openai.com/v1/realtime',
    },
    docsUrl: 'https://platform.openai.com/api-keys',
    bindings: [
      { section: 'tts', model: 'tts-1', voice: 'alloy', endpoint: 'https://api.openai.com/v1/audio/speech' },
      { section: 'stt', model: 'whisper-1', endpoint: 'https://api.openai.com/v1/audio/transcriptions', language: 'auto' },
      { section: 'imageGen', model: 'gpt-image-1', endpoint: 'https://api.openai.com/v1/images/generations', size: '1024x1024' },
      { section: 'realtimeVoice', model: 'gpt-4o-realtime-preview', voice: 'alloy', endpoint: 'wss://api.openai.com/v1/realtime' },
    ],
    quickActions: [
      { id: 'fetch-voices', label: 'Load OpenAI Voices', labelZh: '载入内置音色', section: 'tts', autoRunOnSetup: false },
    ],
  },
  {
    id: 'elevenlabs',
    catalogPresetId: 'elevenlabs',
    providerKind: 'elevenlabs',
    name: 'ElevenLabs',
    nameZh: 'ElevenLabs',
    iconKey: 'elevenlabs',
    badge: 'TTS / STT / Account Voices',
    badgeZh: '高表现力语音',
    description: 'ElevenLabs Multilingual TTS, Scribe STT & account voice sync.',
    descriptionZh: '一键配置 ElevenLabs 语音合成与 Scribe 识别，并同步账号音色库。',
    requiresKey: true,
    baseUrl: 'https://api.elevenlabs.io/v1',
    extraEndpoints: {
      tts: 'https://api.elevenlabs.io/v1/text-to-speech',
      stt: 'https://api.elevenlabs.io/v1/speech-to-text',
    },
    docsUrl: 'https://elevenlabs.io/app/settings/api-keys',
    bindings: [
      { section: 'tts', model: 'eleven_multilingual_v2', voice: '21m00Tcm4TlvDq8ikWAM', endpoint: 'https://api.elevenlabs.io/v1/text-to-speech' },
      { section: 'stt', model: 'scribe_v1', endpoint: 'https://api.elevenlabs.io/v1/speech-to-text', language: 'auto' },
    ],
    quickActions: [
      { id: 'fetch-voices', label: 'Fetch Account Voices', labelZh: '拉取账号音色', section: 'tts', autoRunOnSetup: true },
    ],
  },
  {
    id: 'aliyun-bailian',
    catalogPresetId: 'aliyun-bailian',
    providerKind: 'dashscope',
    name: 'Alibaba Bailian (DashScope)',
    nameZh: '阿里云百炼 (DashScope)',
    iconKey: 'bailian',
    badge: 'CosyVoice / Paraformer / Wanx',
    badgeZh: '国内直连全模态',
    description: 'Alibaba Cloud DashScope for CosyVoice TTS, Paraformer STT & Wanx Image.',
    descriptionZh: '一键配置阿里云百炼 CosyVoice 音色、Paraformer 识别与万相生图。',
    requiresKey: true,
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    docsUrl: 'https://bailian.console.aliyun.com/?apiKey=1',
    bindings: [
      { section: 'tts', model: 'cosyvoice-v2', voice: 'longxiaochun_v2' },
      { section: 'stt', model: 'paraformer-v2', language: 'zh' },
      { section: 'imageGen', model: 'wanx2.1-t2i-turbo', size: '1024x1024' },
    ],
    quickActions: [
      { id: 'fetch-voices', label: 'Load Bailian Voices', labelZh: '载入百炼音色', section: 'tts', autoRunOnSetup: true },
    ],
  },
  {
    id: 'siliconflow-free',
    catalogPresetId: 'siliconflow-free',
    providerKind: 'siliconflow',
    name: 'SiliconFlow',
    nameZh: '硅基流动 (SiliconFlow)',
    iconKey: 'siliconflow',
    badge: 'CosyVoice2 / SenseVoice / FLUX',
    badgeZh: '国内免费专区',
    description: 'SiliconFlow multi-modal API for CosyVoice2 TTS, SenseVoice STT & FLUX Image.',
    descriptionZh: '一键配置硅基流动 CosyVoice2 合成、SenseVoice 识别与 FLUX 生图。',
    requiresKey: true,
    baseUrl: 'https://api.siliconflow.cn/v1',
    docsUrl: 'https://cloud.siliconflow.cn/account/ak',
    bindings: [
      { section: 'tts', model: 'FunAudioLLM/CosyVoice2-0.5B', voice: 'FunAudioLLM/CosyVoice2-0.5B:alex' },
      { section: 'stt', model: 'FunAudioLLM/SenseVoiceSmall', language: 'zh' },
      { section: 'imageGen', model: 'black-forest-labs/FLUX.1-schnell', size: '1024x1024' },
    ],
    quickActions: [
      { id: 'fetch-voices', label: 'Load CosyVoice2 Voices', labelZh: '载入预设音色', section: 'tts', autoRunOnSetup: true },
    ],
  },
  {
    id: 'deepgram',
    catalogPresetId: 'deepgram',
    providerKind: 'deepgram',
    name: 'Deepgram',
    nameZh: 'Deepgram',
    iconKey: 'deepgram',
    badge: 'Nova-2/3 STT + Aura TTS',
    badgeZh: '超低延迟语音',
    description: 'Deepgram low-latency Nova STT and Aura TTS.',
    descriptionZh: '一键配置 Deepgram Nova 语音识别与 Aura 语音合成。',
    requiresKey: true,
    baseUrl: 'https://api.deepgram.com/v1',
    extraEndpoints: {
      stt: 'https://api.deepgram.com/v1/listen',
      tts: 'https://api.deepgram.com/v1/speak',
    },
    docsUrl: 'https://console.deepgram.com/',
    bindings: [
      { section: 'stt', model: 'nova-2', endpoint: 'https://api.deepgram.com/v1/listen', language: 'auto' },
      { section: 'tts', model: 'aura-2-thalia-en', endpoint: 'https://api.deepgram.com/v1/speak' },
    ],
  },
  {
    id: 'fal-ai',
    catalogPresetId: 'fal-ai',
    providerKind: 'fal',
    name: 'Fal.ai',
    nameZh: 'Fal.ai',
    iconKey: 'fal',
    badge: 'FLUX Image Gen',
    badgeZh: '高速生图',
    description: 'Fal.ai serverless FLUX image generation.',
    descriptionZh: '一键配置 Fal.ai Serverless FLUX 图像生成。',
    requiresKey: true,
    baseUrl: 'https://fal.run',
    docsUrl: 'https://fal.ai/dashboard/keys',
    bindings: [
      { section: 'imageGen', model: 'fal-ai/flux-pro/v1.1', endpoint: 'https://fal.run', size: '1024x1024' },
    ],
  },
];

export function getMediaShortcutPreset(id: string): MediaShortcutPreset | undefined {
  const key = (id || '').trim().toLowerCase();
  if (!key) return undefined;
  return MEDIA_SHORTCUT_PRESETS.find(
    (s) => s.id.toLowerCase() === key || s.catalogPresetId.toLowerCase() === key,
  );
}

export function getUiMediaProviderRegistry(): {
  providers: Array<{
    id: string;
    label: string;
    labelZh?: string;
    sections: Array<Exclude<MediaSectionKey, 'webSearch'>>;
    matchHosts?: string[];
    matchIds?: string[];
    matchOAuthIds?: string[];
    keyOptional?: boolean;
    builtin?: boolean;
    defaultModels?: Partial<Record<Exclude<MediaSectionKey, 'webSearch'>, string>>;
    placeholderBaseUrl?: Partial<Record<Exclude<MediaSectionKey, 'webSearch'>, string>>;
    endpointTemplates?: Partial<Record<Exclude<MediaSectionKey, 'webSearch'>, EndpointTemplate>>;
    tts?: {
      protocol: TtsProtocol;
      defaultVoice?: string;
      supportsManualVoiceInput: boolean;
      supportsVoiceFetch: boolean;
      voiceInputLabel?: string;
      voiceInputLabelZh?: string;
      voiceInputPlaceholder?: string;
      voiceInputPlaceholderZh?: string;
      clearRedundantVoice?: boolean;
    };
  }>;
  webSearch: Array<{
    id: string;
    adapter: string;
    label: string;
    defaultBaseUrl?: string;
    keyOptional?: boolean;
  }>;
  shortcuts: readonly MediaShortcutPreset[];
} {
  return {
    providers: MEDIA_PROVIDER_REGISTRY.map((p) => ({
      id: p.id,
      label: p.label,
      ...(p.labelZh ? { labelZh: p.labelZh } : {}),
      sections: p.sections,
      ...(p.matchHosts ? { matchHosts: p.matchHosts } : {}),
      ...(p.matchIds ? { matchIds: p.matchIds } : {}),
      ...(p.matchOAuthIds ? { matchOAuthIds: p.matchOAuthIds } : {}),
      ...(p.keyOptional ? { keyOptional: true } : {}),
      ...(p.builtin ? { builtin: true } : {}),
      ...(p.defaultModels ? { defaultModels: p.defaultModels } : {}),
      ...(p.placeholderBaseUrl ? { placeholderBaseUrl: p.placeholderBaseUrl } : {}),
      ...(p.endpointTemplates ? { endpointTemplates: p.endpointTemplates } : {}),
      ...(p.tts
        ? {
            tts: {
              protocol: p.tts.protocol,
              ...(p.tts.defaultVoice !== undefined ? { defaultVoice: p.tts.defaultVoice } : {}),
              supportsManualVoiceInput: p.tts.supportsManualVoiceInput,
              supportsVoiceFetch: p.tts.supportsVoiceFetch,
              ...(p.tts.voiceInputLabel ? { voiceInputLabel: p.tts.voiceInputLabel } : {}),
              ...(p.tts.voiceInputLabelZh ? { voiceInputLabelZh: p.tts.voiceInputLabelZh } : {}),
              ...(p.tts.voiceInputPlaceholder ? { voiceInputPlaceholder: p.tts.voiceInputPlaceholder } : {}),
              ...(p.tts.voiceInputPlaceholderZh ? { voiceInputPlaceholderZh: p.tts.voiceInputPlaceholderZh } : {}),
              ...(p.tts.clearRedundantVoice ? { clearRedundantVoice: true } : {}),
            },
          }
        : {}),
    })),
    webSearch: WEB_SEARCH_PROVIDER_REGISTRY.map((w) => ({
      id: w.id,
      adapter: w.adapter,
      label: w.label,
      ...(w.defaultBaseUrl ? { defaultBaseUrl: w.defaultBaseUrl } : {}),
      ...(w.keyOptional ? { keyOptional: true } : {}),
    })),
    shortcuts: MEDIA_SHORTCUT_PRESETS,
  };
}
