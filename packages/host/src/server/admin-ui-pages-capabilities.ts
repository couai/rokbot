import { ADMIN_UI_CAP_SHARED_JS } from './admin-ui/capabilities/shared.js';
import { ADMIN_UI_CAP_MODELS_CATALOG_JS } from './admin-ui/capabilities/models-catalog.js';
import { ADMIN_UI_CAP_MODELS_PROVIDER_VIEWS_JS } from './admin-ui/capabilities/models-provider-views.js';
import { ADMIN_UI_CAP_MODELS_PAGE_JS } from './admin-ui/capabilities/models-page.js';
import { ADMIN_UI_CAP_MODELS_EVENTS_PROVIDERS_JS } from './admin-ui/capabilities/models-events-providers.js';
import { ADMIN_UI_CAP_MODELS_EVENTS_ROUTING_JS } from './admin-ui/capabilities/models-events-routing.js';
import { ADMIN_UI_CAP_MODELS_MODALS_ONBOARDING_JS } from './admin-ui/capabilities/models-modals-onboarding.js';
import { ADMIN_UI_CAP_MODELS_MODALS_CONFIG_JS } from './admin-ui/capabilities/models-modals-config.js';
import { ADMIN_UI_CAP_VOICE_MEDIA_RENDER_JS } from './admin-ui/capabilities/voice-media-render.js';
import { ADMIN_UI_CAP_VOICE_MEDIA_EVENTS_JS } from './admin-ui/capabilities/voice-media-events.js';
import { ADMIN_UI_CAP_EXTENSIONS_JS } from './admin-ui/capabilities/extensions.js';
import { ADMIN_UI_CAP_WEBHOOKS_MEMORY_JS } from './admin-ui/capabilities/webhooks-memory.js';

export const ADMIN_UI_PAGES_CAPABILITIES_JS = [
  ADMIN_UI_CAP_SHARED_JS,
  ADMIN_UI_CAP_MODELS_CATALOG_JS,
  ADMIN_UI_CAP_MODELS_PROVIDER_VIEWS_JS,
  ADMIN_UI_CAP_MODELS_PAGE_JS,
  ADMIN_UI_CAP_MODELS_EVENTS_PROVIDERS_JS,
  ADMIN_UI_CAP_MODELS_EVENTS_ROUTING_JS,
  ADMIN_UI_CAP_MODELS_MODALS_ONBOARDING_JS,
  ADMIN_UI_CAP_MODELS_MODALS_CONFIG_JS,
  ADMIN_UI_CAP_VOICE_MEDIA_RENDER_JS,
  ADMIN_UI_CAP_VOICE_MEDIA_EVENTS_JS,
  ADMIN_UI_CAP_EXTENSIONS_JS,
  ADMIN_UI_CAP_WEBHOOKS_MEMORY_JS,
].join('\n');
