import { oauthEntry } from './oauth-entry.js';
import type { CatalogEntry } from './types.js';

export const FINANCE_ENTRIES: CatalogEntry[] = [
  oauthEntry(
    'stripe',
    'Stripe',
    'finance',
    'Inspect Stripe customers, charges, subscriptions, and invoices.',
    ['read_only'],
    [{ name: 'stripe_list_charges', description: 'List recent Stripe charges', readOnly: true }],
    {
      authType: 'oauth',
      connectionMode: 'remote-mcp-oauth',
      mcpEndpointUrl: 'https://mcp.stripe.com',
      supportsDcr: true,
      composioToolkit: 'stripe',
      authFields: [
        { key: 'apiKey', label: 'Restricted API Key', labelZh: 'Stripe Restricted Key', type: 'password', placeholder: 'rk_live_... / rk_test_...', required: true },
      ],
      tokenGuideUrl: 'https://dashboard.stripe.com/apikeys',
    },
  ),
];
