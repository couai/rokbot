import { oauthEntry } from './oauth-entry.js';
import type { CatalogEntry } from './types.js';

export const SALES_ENTRIES: CatalogEntry[] = [
  oauthEntry(
    'hubspot',
    'HubSpot',
    'sales',
    'Search CRM contacts, companies, and deals in HubSpot.',
    ['crm.objects.contacts.read'],
    [{ name: 'hubspot_search_contacts', description: 'Search HubSpot CRM contacts', readOnly: true }],
    {
      connectionMode: 'remote-mcp-oauth',
      mcpEndpointUrl: 'https://mcp.hubspot.com',
      supportsDcr: true,
      composioToolkit: 'hubspot',
      oauthProvider: {
        authorizeUrl: 'https://app.hubspot.com/oauth/authorize',
        tokenUrl: 'https://api.hubapi.com/oauth/v1/token',
        scopes: ['crm.objects.contacts.read'],
        tokenEndpointAuthMethod: 'client_secret_post',
        docsUrl: 'https://developers.hubspot.com/',
      },
      authFields: [
        { key: 'token', label: 'Private App Token', labelZh: 'Private App Token', type: 'password', placeholder: 'pat-na1-...' },
      ],
    },
  ),
  oauthEntry(
    'salesforce',
    'Salesforce',
    'sales',
    'Query Salesforce accounts, leads, and opportunities via SOQL.',
    ['api', 'refresh_token'],
    [{ name: 'salesforce_query', description: 'Run a Salesforce SOQL query', readOnly: true }],
    {
      connectionMode: 'gateway',
      composioToolkit: 'salesforce',
      oauthProvider: {
        authorizeUrl: 'https://login.salesforce.com/services/oauth2/authorize',
        tokenUrl: 'https://login.salesforce.com/services/oauth2/token',
        scopes: ['api', 'refresh_token'],
        tokenEndpointAuthMethod: 'client_secret_post',
        docsUrl: 'https://help.salesforce.com/s/articleView?id=sf.connected_app_overview.htm',
      },
    },
  ),
  oauthEntry(
    'intercom',
    'Intercom',
    'sales',
    'Search customer conversations, contacts, and help center articles via MCP.',
    ['read'],
    [{ name: 'intercom_search_conversations', description: 'Search Intercom conversations', readOnly: true }],
    {
      connectionMode: 'remote-mcp-oauth',
      mcpEndpointUrl: 'https://mcp.intercom.com/mcp',
      supportsDcr: true,
      composioToolkit: 'intercom',
      authFields: [
        { key: 'token', label: 'Access Token', labelZh: 'Intercom Access Token', type: 'password', placeholder: 'dG9r...' },
      ],
    },
  ),
  oauthEntry(
    'zendesk',
    'Zendesk',
    'sales',
    'Query support tickets, users, and help desk queues in Zendesk.',
    ['read'],
    [{ name: 'zendesk_search_tickets', description: 'Search Zendesk tickets', readOnly: true }],
    {
      connectionMode: 'gateway',
      composioToolkit: 'zendesk',
      authFields: [
        { key: 'token', label: 'API Token', labelZh: 'Zendesk API Token', type: 'password', placeholder: 'Zendesk API token' },
      ],
    },
  ),
];
