export const MEDIA_SECTION_KEYS = [
  'realtimeVoice',
  'stt',
  'tts',
  'imageGen',
  'videoGen',
  'webSearch',
] as const;

export type MediaSectionKey = (typeof MEDIA_SECTION_KEYS)[number];

export const MEDIA_SECTION_EXTRA_ENDPOINT_KEY: Record<MediaSectionKey, string> = {
  realtimeVoice: 'realtime',
  stt: 'stt',
  tts: 'tts',
  imageGen: 'image',
  videoGen: 'video',
  webSearch: 'webSearch',
};

export interface EndpointTemplate {
  mode: 'append-path' | 'origin-path' | 'fixed' | 'base-as-is' | 'websocket';
  path?: string;
  alreadyTerminalPattern?: string;
  fixedUrl?: string;
}

export interface MediaProbeConfig {
  strategy: 'openrouter-key-or-models' | 'origin-get' | 'models-get' | 'head-or-get';
  path?: string;
  authHeader?: 'bearer' | 'xi-api-key' | 'token';
  require2xx?: boolean;
}

export type TtsProtocol = 'openai-speech' | 'fish-tts' | 'elevenlabs-tts' | 'volcengine-tts' | 'deepgram-speak';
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
    adapter: 'openai-images' | 'openrouter-images' | 'chatgpt-codex-images' | 'seedream';
    stripBaseSuffixPattern?: string;
    defaultProviderId?: string;
    extraHeaders?: Record<string, string>;
  };
  videoGen?: {
    adapter: 'openai-videos' | 'openrouter-videos' | 'seedance';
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
