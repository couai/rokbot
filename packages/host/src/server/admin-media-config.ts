import type { HostDatabase } from '../storage/db.js';
import { pickCodexDriverModelFromDb, resolveGenerationConfig } from './admin-media/generation.js';
import { resolveSpeechConfig, resolveVoiceConfig } from './admin-media/speech.js';
import { resolveWebServicesConfig } from './admin-media/web-search.js';
import type {
  ExternalAdminMediaResolver,
  MediaFileConfig,
  SpeechFileConfig,
  VoiceFileConfig,
  WebServicesFileConfig,
} from './external-services.js';

export { promoteMediaConnectionToUnifiedProvider } from './admin-media/provider-promotion.js';
export {
  resolveAllAdminMediaSectionsLive,
  resolveConnectionForTest,
  resolveMediaSectionFromModelProvider,
} from './admin-media/section-resolution.js';
export {
  DEFAULT_MEDIA_CONFIG,
  mergeMediaSection,
  normalizeMediaConfig,
  redactMediaConfig,
  type MediaConnectionEntry,
} from './admin-media/sections.js';
export {
  deriveMediaEndpointForProvider,
  detectMediaProviderKind,
  getOriginOrCleanBase,
  MEDIA_SECTION_KEYS,
  SUPPORTED_WEB_SEARCH_ADAPTERS,
  type MediaSectionKey,
} from './media-provider-registry.js';

export function buildExternalAdminMediaResolver(db: HostDatabase): ExternalAdminMediaResolver {
  return {
    getSpeechConfig(): SpeechFileConfig | null {
      return resolveSpeechConfig(db);
    },
    getVoiceConfig(): VoiceFileConfig | null {
      return resolveVoiceConfig(db);
    },
    getCodexDriverModel(providerId?: string): string | null {
      return pickCodexDriverModelFromDb(db, providerId);
    },
    getMediaConfig(fileFallback: MediaFileConfig | null): MediaFileConfig | null {
      return resolveGenerationConfig(db, fileFallback);
    },
    getWebServicesConfig(fileFallback: WebServicesFileConfig | null): WebServicesFileConfig | null {
      return resolveWebServicesConfig(db, fileFallback);
    },
  };
}
