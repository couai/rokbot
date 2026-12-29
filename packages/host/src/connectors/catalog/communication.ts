import { oauthEntry } from './oauth-entry.js';
import type { CatalogEntry } from './types.js';

export const COMMUNICATION_ENTRIES: CatalogEntry[] = [
  oauthEntry(
    'slack',
    'Slack',
    'comm',
    'Read channels, search messages, and post updates to Slack.',
    ['channels:read', 'chat:write'],
    [
      { name: 'slack_list_channels', description: 'List Slack channels', readOnly: true, params: { limit: { type: 'number' } } },
      { name: 'slack_post_message', description: 'Post a message to a Slack channel', params: { channel: { type: 'string' }, text: { type: 'string' } } },
    ],
    {
      featured: true,
      connectionMode: 'remote-mcp-oauth',
      mcpEndpointUrl: 'https://mcp.slack.com/mcp',
      supportsDcr: true,
      composioToolkit: 'slack',
      oauthProvider: {
        authorizeUrl: 'https://slack.com/oauth/v2/authorize',
        tokenUrl: 'https://slack.com/api/oauth.v2.access',
        scopes: ['channels:read', 'chat:write'],
        tokenEndpointAuthMethod: 'client_secret_post',
        docsUrl: 'https://api.slack.com/apps',
      },
      authFields: [
        { key: 'token', label: 'Bot User OAuth Token', labelZh: 'Bot Token', type: 'password', placeholder: 'xoxb-...', required: true },
      ],
      tokenGuideUrl: 'https://api.slack.com/apps',
    },
  ),
  oauthEntry(
    'discord',
    'Discord',
    'comm',
    'Read guild channels and send messages via Discord bot/OAuth.',
    ['identify', 'messages.read'],
    [{ name: 'discord_send_message', description: 'Send a Discord message' }],
    {
      connectionMode: 'gateway',
      composioToolkit: 'discord',
      oauthProvider: {
        authorizeUrl: 'https://discord.com/api/oauth2/authorize',
        tokenUrl: 'https://discord.com/api/oauth2/token',
        scopes: ['identify', 'messages.read'],
        tokenEndpointAuthMethod: 'client_secret_post',
        docsUrl: 'https://discord.com/developers/applications',
      },
      authFields: [
        { key: 'token', label: 'Bot Token', labelZh: 'Bot Token', type: 'password', placeholder: 'Discord bot token', required: true },
      ],
      tokenGuideUrl: 'https://discord.com/developers/applications',
    },
  ),
  oauthEntry(
    'telegram',
    'Telegram',
    'comm',
    'Send and receive Telegram bot messages.',
    ['bot'],
    [
      { name: 'telegram_get_me', description: 'Verify Telegram bot identity', readOnly: true, params: {} },
      { name: 'telegram_send_message', description: 'Send a Telegram message', params: { chat_id: { type: 'string' }, text: { type: 'string' } } },
      { name: 'telegram_get_updates', description: 'Fetch recent Telegram bot updates', readOnly: true, params: { limit: { type: 'number' }, offset: { type: 'number' } } },
    ],
    {
      authType: 'bearer',
      connectionMode: 'token',
      composioToolkit: 'telegram',
      authFields: [
        { key: 'token', label: 'Bot Token (@BotFather)', labelZh: 'Bot Token (@BotFather)', type: 'password', placeholder: '123456:ABC-DEF...', required: true },
      ],
      tokenGuideUrl: 'https://t.me/BotFather',
    },
  ),
  oauthEntry(
    'feishu',
    'Feishu / Lark',
    'comm',
    'Connect Feishu/Lark docs, chats, drive, and notifications.',
    ['im:message', 'im:chat:readonly', 'docx:document:readonly', 'drive:drive:readonly'],
    [
      { name: 'feishu_list_chats', description: 'List Feishu/Lark chats the bot has joined', readOnly: true, params: { page_size: { type: 'number' } } },
      { name: 'feishu_send_message', description: 'Send a Feishu/Lark text message', params: { receive_id: { type: 'string' }, receive_id_type: { type: 'string' }, text: { type: 'string' } } },
      { name: 'feishu_list_messages', description: 'List messages in a Feishu/Lark chat', readOnly: true, params: { container_id: { type: 'string' }, page_size: { type: 'number' } } },
      { name: 'feishu_read_doc', description: 'Read raw text content of a Feishu/Lark docx document', readOnly: true, params: { document_id: { type: 'string' } } },
      { name: 'feishu_create_doc', description: 'Create a new Feishu/Lark docx document', params: { title: { type: 'string' }, folder_token: { type: 'string' } } },
      { name: 'feishu_search_drive', description: 'Search files in Feishu/Lark Drive', readOnly: true, params: { query: { type: 'string' }, count: { type: 'number' } } },
    ],
    {
      featured: true,
      connectionMode: 'app-secret',
      composioToolkit: 'lark',
      oauthProvider: {
        authorizeUrl: 'https://open.feishu.cn/open-apis/authen/v1/authorize',
        tokenUrl: 'https://open.feishu.cn/open-apis/authen/v2/oauth/token',
        scopes: ['im:message', 'im:chat:readonly', 'docx:document:readonly'],
        tokenEndpointAuthMethod: 'client_secret_post',
        docsUrl: 'https://open.feishu.cn/app',
      },
      authFields: [
        {
          key: 'region',
          label: 'Region',
          labelZh: '区域',
          type: 'select',
          defaultValue: 'feishu',
          options: [
            { value: 'feishu', label: '飞书国内 (open.feishu.cn)' },
            { value: 'lark', label: 'Lark 海外 (open.larksuite.com)' },
          ],
        },
        { key: 'appId', label: 'App ID', labelZh: 'App ID', type: 'text', placeholder: 'cli_...', required: true },
        { key: 'appSecret', label: 'App Secret', labelZh: 'App Secret', type: 'password', placeholder: 'App Secret', required: true },
        { key: 'accessToken', label: 'User Access Token (Optional)', labelZh: 'User Access Token（可选）', type: 'password', placeholder: 'u-...' },
      ],
      tokenGuideUrl: 'https://open.feishu.cn/app',
    },
  ),
  oauthEntry(
    'dingtalk',
    'DingTalk',
    'comm',
    'Send DingTalk group notifications and connect internal enterprise apps.',
    ['robot'],
    [
      { name: 'dingtalk_send_message', description: 'Send a DingTalk robot message', params: { text: { type: 'string' }, title: { type: 'string' } } },
    ],
    {
      connectionMode: 'app-secret',
      authFields: [
        { key: 'appKey', label: 'AppKey / Client ID', labelZh: 'AppKey', type: 'text', placeholder: 'ding...' },
        { key: 'appSecret', label: 'AppSecret / Client Secret', labelZh: 'AppSecret', type: 'password', placeholder: 'AppSecret' },
        { key: 'webhookUrl', label: 'Custom Robot Webhook URL', labelZh: '群机器人 Webhook 地址', type: 'url', placeholder: 'https://oapi.dingtalk.com/robot/send?access_token=...' },
      ],
      tokenGuideUrl: 'https://open-dev.dingtalk.com/',
    },
  ),
  oauthEntry(
    'wecom',
    'WeCom',
    'comm',
    'Connect WeCom (企业微信) enterprise apps and group webhooks.',
    ['message'],
    [
      { name: 'wecom_send_message', description: 'Send a WeCom app or webhook message', params: { text: { type: 'string' }, touser: { type: 'string' } } },
    ],
    {
      connectionMode: 'app-secret',
      authFields: [
        { key: 'corpId', label: 'Corp ID', labelZh: '企业 ID (CorpID)', type: 'text', placeholder: 'ww...' },
        { key: 'agentId', label: 'Agent ID', labelZh: '应用 AgentId', type: 'text', placeholder: '1000002' },
        { key: 'corpSecret', label: 'Corp Secret', labelZh: '应用 Secret', type: 'password', placeholder: 'Secret' },
        { key: 'webhookUrl', label: 'Group Bot Webhook URL', labelZh: '群机器人 Webhook 地址', type: 'url', placeholder: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=...' },
      ],
      tokenGuideUrl: 'https://work.weixin.qq.com/wework_admin/frame',
    },
  ),
];
