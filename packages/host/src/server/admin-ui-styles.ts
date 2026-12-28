import { ADMIN_STYLES_TOKENS_BASE } from './admin-ui/styles/tokens-and-base.js';
import { ADMIN_STYLES_CONTROLS_LAYOUT } from './admin-ui/styles/controls-and-layout.js';
import { ADMIN_STYLES_MODELS_WAVE1 } from './admin-ui/styles/models-and-wave1.js';
import { ADMIN_STYLES_PROVIDERS_OAUTH } from './admin-ui/styles/providers-oauth-magpie.js';
import { ADMIN_STYLES_VOICE_MEDIA } from './admin-ui/styles/voice-media-and-modals.js';
import { ADMIN_STYLES_BOXES_UPDATES } from './admin-ui/styles/boxes-and-updates.js';

export const ADMIN_STYLES = [
  ADMIN_STYLES_TOKENS_BASE,
  ADMIN_STYLES_CONTROLS_LAYOUT,
  ADMIN_STYLES_MODELS_WAVE1,
  ADMIN_STYLES_PROVIDERS_OAUTH,
  ADMIN_STYLES_VOICE_MEDIA,
  ADMIN_STYLES_BOXES_UPDATES,
].join('\n');
