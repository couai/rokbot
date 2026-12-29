import { ADMIN_UI_OPS_SHARED_JS } from './admin-ui/ops/shared.js';
import { ADMIN_UI_OPS_BOX_CONFIG_JS } from './admin-ui/ops/box-config.js';
import { ADMIN_UI_OPS_DISPLAY_JS } from './admin-ui/ops/display.js';
import { ADMIN_UI_OPS_EXECUTION_PAGE_JS } from './admin-ui/ops/execution-page.js';
import { ADMIN_UI_OPS_EXECUTION_EVENTS_JS } from './admin-ui/ops/execution-events.js';
import { ADMIN_UI_OPS_DEVICES_JS } from './admin-ui/ops/devices.js';
import { ADMIN_UI_OPS_UPDATES_JS } from './admin-ui/ops/updates.js';
import { ADMIN_UI_OPS_USERS_JS } from './admin-ui/ops/users.js';
import { ADMIN_UI_OPS_AUDIT_JS } from './admin-ui/ops/audit.js';
import { ADMIN_UI_OPS_DIAGNOSTICS_JS } from './admin-ui/ops/diagnostics.js';

// Each fragment includes its boundary newlines. Keep the script and its literal type intact.
export const ADMIN_UI_PAGES_OPS_JS = `\
${ADMIN_UI_OPS_SHARED_JS}\
${ADMIN_UI_OPS_BOX_CONFIG_JS}\
${ADMIN_UI_OPS_DISPLAY_JS}\
${ADMIN_UI_OPS_EXECUTION_PAGE_JS}\
${ADMIN_UI_OPS_EXECUTION_EVENTS_JS}\
${ADMIN_UI_OPS_DEVICES_JS}\
${ADMIN_UI_OPS_UPDATES_JS}\
${ADMIN_UI_OPS_USERS_JS}\
${ADMIN_UI_OPS_AUDIT_JS}\
${ADMIN_UI_OPS_DIAGNOSTICS_JS}`;
