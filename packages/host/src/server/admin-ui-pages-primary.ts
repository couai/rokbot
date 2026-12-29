import { ADMIN_UI_PRIMARY_SHARED_JS } from './admin-ui/pages-primary/shared.js';
import { ADMIN_UI_PRIMARY_OVERVIEW_JS } from './admin-ui/pages-primary/overview.js';
import { ADMIN_UI_PRIMARY_USAGE_JS } from './admin-ui/pages-primary/usage.js';
import { ADMIN_UI_PRIMARY_TASKS_JS } from './admin-ui/pages-primary/tasks.js';
import { ADMIN_UI_PRIMARY_BOTS_JS } from './admin-ui/pages-primary/bots.js';

// Each fragment includes its boundary newlines. Preserve script order and the literal type.
export const ADMIN_UI_PAGES_PRIMARY_JS = `\
${ADMIN_UI_PRIMARY_SHARED_JS}\
${ADMIN_UI_PRIMARY_OVERVIEW_JS}\
${ADMIN_UI_PRIMARY_USAGE_JS}\
${ADMIN_UI_PRIMARY_TASKS_JS}\
${ADMIN_UI_PRIMARY_BOTS_JS}`;
