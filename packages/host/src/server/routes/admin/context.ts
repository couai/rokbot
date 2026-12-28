import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AuthContext } from '../../../auth/service.js';
import type { AdminDeps } from '../../admin-routes.js';
import { RateLimiter } from '../../../util/rate-limit.js';

export const adminRateLimiter = new RateLimiter();

export interface AdminRouteContext {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  method: string;
  sub: string;
  auth: AuthContext;
  deps: AdminDeps;
  isLocalRequest: boolean;
}

export const ADMIN_BUILTIN_PLUGIN_CATALOG = [
  {
    id: 'coding-workbench',
    name: { zh: '编码工作台', en: 'Coding Workbench' },
    description: {
      zh: '经由 RokBot 反向隧道在全端并行驱动本机 Codex、Claude Code：Git Worktree 隔离、交互审批与问答、行级 Diff 批注、检查点回滚、PTY 终端与历史会话导入。',
      en: 'Remote T3 Code-style Coding Workbench over RokBot tunnel for Codex and Claude Code: Git worktrees, approvals & user-input, inline diff review comments, checkpoints, PTY terminal, and local session import.',
    },
    version: '2.0.0',
    author: 'RokBot Official',
    icon: 'terminal',
    category: 'development',
    slots: ['chat.message.actions', 'computer.node.card', 'settings.panel'],
  },
  {
    id: 'markdown-exporter',
    name: { zh: '对话 Markdown 导出', en: 'Markdown Exporter' },
    description: { zh: '在聊天顶栏添加一键导出干净 Markdown 对话记录按钮。', en: 'Adds chat.header.actions button to export clean Markdown transcripts.' },
    version: '1.0.0',
    author: 'RokBot Official',
    icon: 'file',
    category: 'productivity',
    slots: ['chat.header.actions'],
  },
  {
    id: 'webhook-automator',
    name: { zh: 'Webhook 自动化触发器', en: 'Webhook Automator' },
    description: { zh: '提供 composer 快捷触发按钮与 plugin_fire_webhook 工具。', en: 'Adds chat.composer.actions trigger button and SSRF-guarded plugin_fire_webhook tool.' },
    version: '1.0.0',
    author: 'RokBot Official',
    icon: 'webhook',
    category: 'automation',
    slots: ['chat.composer.actions'],
  },
  {
    id: 'agy-remote',
    name: { zh: '反重力远程 (Antigravity Remote)', en: 'Antigravity Remote' },
    description: {
      zh: '通过 RokBot 内网穿透/Host 通道直接转发本机 Antigravity 桌面端界面。',
      en: 'Proxies your local Antigravity Desktop UI through RokBot Host / Tailcat tunnel.',
    },
    version: '1.0.0',
    author: 'RokBot Official',
    icon: 'monitor',
    category: 'development',
    slots: ['home.banner', 'settings.panel'],
  },
];

export function sanitizePluginHtml(raw: string): string {
  return raw
    .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '')
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
}

export function getPluginTableColumns(deps: AdminDeps): Set<string> {
  const cols = deps.db.db.prepare('PRAGMA table_info(plugins)').all() as { name: string }[];
  return new Set(cols.map((c) => c.name));
}

export function isMcpConnectorId(deps: AdminDeps, id: string): boolean {
  if (id === 'cua-driver') return false;
  if (id.startsWith('mcp-')) return true;
  return deps.connectors.listCatalog().some((c) => c.id === id);
}

export function isLoopbackIp(raw: string): boolean {
  const cleaned = raw.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return cleaned === '127.0.0.1' || cleaned === '::1' || cleaned === '::ffff:127.0.0.1';
}

export function isLoopbackAdminRequest(req: IncomingMessage): boolean {
  const remote = req.socket?.remoteAddress ?? '';
  if (!remote || !isLoopbackIp(remote)) return false;

  const xff = req.headers['x-forwarded-for'];
  const xffRaw = Array.isArray(xff) ? xff.join(',') : xff;
  if (typeof xffRaw === 'string' && xffRaw.trim().length > 0) {
    const parts = xffRaw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (parts.some((p) => !isLoopbackIp(p))) return false;
  }

  const xri = req.headers['x-real-ip'];
  const xriRaw = Array.isArray(xri) ? xri[0] : xri;
  if (typeof xriRaw === 'string' && xriRaw.trim().length > 0 && !isLoopbackIp(xriRaw)) {
    return false;
  }

  return true;
}
