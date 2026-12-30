import { clearCachedConfigFiles } from './external-services/config.js';
import { clearTtsStreamFormatCache } from './external-services/tts.js';

export {
  getConfiguredMediaCapabilities,
  getVoiceOptions,
  isImageGenConfigured,
  isSttConfigured,
  isTtsConfigured,
  isVideoGenConfigured,
  isVoiceCallsEnabled,
  readMediaConfig,
  readSpeechConfig,
  readVoiceConfig,
  readWebServicesConfig,
  registerExternalAdminMediaResolver,
  registerExternalOAuthResolver,
  unregisterExternalAdminMediaResolver,
  unregisterExternalOAuthResolver,
  type ExternalAdminMediaResolver,
  type ExternalOAuthResolver,
  type MediaFileConfig,
  type MediaModelConfig,
  type MediaProviderConfig,
  type SpeechFileConfig,
  type VoiceCandidateConfig,
  type VoiceFileConfig,
  type VoiceOptionItem,
  type WebProviderConfig,
  type WebServicesFileConfig,
} from './external-services/config.js';
export {
  generateMediaImage,
  generateMediaImageDirect,
  generateMediaImageWithResult,
} from './external-services/media-image.js';
export {
  generateMediaVideo,
  generateMediaVideoDirect,
  generateMediaVideoWithResult,
} from './external-services/media-video.js';
export { cleanSttTranscript, transcribeAudio, transcribeAudioDirect } from './external-services/stt.js';
export {
  synthesizeSpeechDirect,
  synthesizeSpeechFromConfig,
  synthesizeSpeechFromConfigWithResult,
  synthesizeSpeechRawStreamDirect,
  synthesizeSpeechRawStreamFromConfig,
  synthesizeSpeechStreamDirect,
  synthesizeSpeechStreamFromConfig,
} from './external-services/tts.js';
export {
  streamRawAudioResponse,
  streamTtsResponseToChunks,
  type VoiceTtsStreamChunk,
} from './external-services/tts-audio.js';
export type { TtsStreamFormat } from './external-services/tts-request.js';
export { runWebFetch } from './external-services/web-fetch.js';
export { runWebSearch, runWebSearchDirect } from './external-services/web-search.js';

// Config changes also invalidate negotiated formats. Live server registrations stay active.
export function clearExternalServiceConfigCache(): void {
  clearCachedConfigFiles();
  clearTtsStreamFormatCache();
}
