import { ADMIN_UI_CORE_DEFAULTS_JS } from './admin-ui/core/defaults.js';
import { ADMIN_UI_CORE_LOCALIZATION_JS } from './admin-ui/core/localization.js';
import { ADMIN_UI_CORE_STATE_AND_PREFERENCES_JS } from './admin-ui/core/state-and-preferences.js';
import { ADMIN_UI_CORE_SHARED_JS } from './admin-ui/core/shared.js';
import { ADMIN_UI_CORE_ROUTING_JS } from './admin-ui/core/routing.js';
import { ADMIN_UI_CORE_CONTROLS_JS } from './admin-ui/core/controls.js';
import { ADMIN_UI_CORE_MODALS_JS } from './admin-ui/core/modals.js';
import { ADMIN_UI_CORE_CHARTS_JS } from './admin-ui/core/charts.js';
import { ADMIN_UI_CORE_BRAND_TILES_JS } from './admin-ui/core/brand-tiles.js';
import { ADMIN_UI_CORE_MODEL_PICKER_JS } from './admin-ui/core/model-picker.js';
import { ADMIN_UI_CORE_MEDIA_MODEL_PICKER_JS } from './admin-ui/core/media-model-picker.js';
import { ADMIN_UI_CORE_UPDATES_JS } from './admin-ui/core/updates.js';

// Each fragment includes its boundary newlines. Preserve script order and the literal type.
export const ADMIN_UI_CORE_JS = `\
${ADMIN_UI_CORE_DEFAULTS_JS}\
${ADMIN_UI_CORE_LOCALIZATION_JS}\
${ADMIN_UI_CORE_STATE_AND_PREFERENCES_JS}\
${ADMIN_UI_CORE_SHARED_JS}\
${ADMIN_UI_CORE_ROUTING_JS}\
${ADMIN_UI_CORE_CONTROLS_JS}\
${ADMIN_UI_CORE_MODALS_JS}\
${ADMIN_UI_CORE_CHARTS_JS}\
${ADMIN_UI_CORE_BRAND_TILES_JS}\
${ADMIN_UI_CORE_MODEL_PICKER_JS}\
${ADMIN_UI_CORE_MEDIA_MODEL_PICKER_JS}\
${ADMIN_UI_CORE_UPDATES_JS}`;
