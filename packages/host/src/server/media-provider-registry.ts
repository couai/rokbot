import { MEDIA_PROVIDER_REGISTRY, WEB_SEARCH_PROVIDER_REGISTRY } from './media/descriptors.js';
import { MEDIA_SHORTCUT_PRESETS, type MediaShortcutPreset } from './media/shortcuts.js';
import type { EndpointTemplate, MediaSectionKey, TtsProtocol } from './media/types.js';

export {
  getMediaProviderDescriptor,
  getWebSearchProviderDescriptor,
  KEY_OPTIONAL_MEDIA_PROVIDERS,
  MEDIA_PROVIDER_REGISTRY,
  SUPPORTED_WEB_SEARCH_ADAPTERS,
  WEB_SEARCH_PROVIDER_REGISTRY,
} from './media/descriptors.js';
export {
  deriveMediaEndpointForProvider,
  detectMediaProviderKind,
  getOriginOrCleanBase,
  normalizeWebSearchBaseUrl,
  resolveMediaProviderId,
} from './media/endpoints.js';
export {
  generationDefaults,
  getSupportedImageAdapters,
  resolveImageProviderEntry,
  resolveVideoProviderEntry,
} from './media/generation-providers.js';
export {
  getMediaShortcutPreset,
  MEDIA_SHORTCUT_PRESETS,
  type MediaShortcutBinding,
  type MediaShortcutPreset,
  type MediaShortcutQuickAction,
} from './media/shortcuts.js';
export {
  MEDIA_SECTION_EXTRA_ENDPOINT_KEY,
  MEDIA_SECTION_KEYS,
  type EndpointTemplate,
  type MediaProbeConfig,
  type MediaProviderDescriptor,
  type MediaSectionKey,
  type StaticVoiceItem,
  type SttProtocol,
  type TtsProtocol,
  type VoiceFetchAdapterKind,
  type WebSearchProviderDescriptor,
} from './media/types.js';
export {
  fetchVoicesForProvider,
  type FetchedVoiceItem,
  type FetchVoicesForProviderResult,
} from './media/voice-discovery.js';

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
