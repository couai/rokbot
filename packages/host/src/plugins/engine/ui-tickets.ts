import { newToken } from '../../util/ids.js';
import { AGY_REMOTE_MOUNT_PREFIX, AGY_REMOTE_PLUGIN_ID } from '../agy-remote.js';
import { CODING_WORKBENCH_MOUNT_PREFIX, CODING_WORKBENCH_PLUGIN_ID } from '../coding-workbench-remote.js';
import { sanitizePanelHtml, type InstalledPluginRecord, type UiTicketEntry } from '../types.js';

const UI_TICKET_TTL_MS = 5 * 60_000;
export const MAX_UI_TICKETS = 1024;

function escapeHtml(text: string): string {
  return text.replace(/[<>&"']/g, (ch) =>
    ch === '<' ? '&lt;' : ch === '>' ? '&gt;' : ch === '&' ? '&amp;' : ch === '"' ? '&quot;' : '&#39;',
  );
}

export function issueUiTicket(tickets: Map<string, UiTicketEntry>, cleanId: string, userId: string) {
  const now = Date.now();
  for (const [k, v] of tickets.entries()) {
    if (v.expiresAtMs <= now) tickets.delete(k);
  }
  while (tickets.size >= MAX_UI_TICKETS) {
    const oldestKey = tickets.keys().next().value;
    if (oldestKey === undefined) break;
    tickets.delete(oldestKey);
  }

  const ticket = newToken();
  const expiresAt = now + UI_TICKET_TTL_MS;
  tickets.set(ticket, { pluginId: cleanId, userId, expiresAtMs: expiresAt });
  const url =
    cleanId === AGY_REMOTE_PLUGIN_ID
      ? `${AGY_REMOTE_MOUNT_PREFIX}/?ticket=${ticket}`
      : cleanId === CODING_WORKBENCH_PLUGIN_ID
        ? `${CODING_WORKBENCH_MOUNT_PREFIX}/?ticket=${ticket}`
        : `/plugin-ui/${encodeURIComponent(cleanId)}/?ticket=${ticket}`;
  return {
    ticket,
    url,
    expiresAt,
  };
}

export function verifyUiTicketDetails(
  tickets: Map<string, UiTicketEntry>,
  pluginId: string,
  ticket: string | null | undefined,
): UiTicketEntry | null {
  if (!ticket) return null;
  const entry = tickets.get(ticket);
  if (!entry) return null;
  if (entry.expiresAtMs <= Date.now()) {
    tickets.delete(ticket);
    return null;
  }
  if (entry.pluginId !== pluginId) return null;
  return entry;
}

export function renderPluginUiHtml(plugin: InstalledPluginRecord, theme: 'light' | 'dark') {
  const bg = theme === 'dark' ? '#141414' : '#FCFCFC';
  const fg = theme === 'dark' ? '#F5F5F7' : '#141414';
  const safeTitle = escapeHtml(plugin.nameI18n.en);
  const rawPanel = plugin.manifest?.ui?.panelHtml;
  const bodyHtml = rawPanel
    ? sanitizePanelHtml(rawPanel)
    : `<main style="padding:20px"><h2>${safeTitle}</h2><p>${escapeHtml(plugin.descriptionI18n.en)}</p></main>`;

  const hasDocShell = /<!doctype|<html\b/i.test(bodyHtml);
  const html = hasDocShell
    ? bodyHtml.replace(/<html\b([^>]*)>/i, `<html$1 data-theme="${theme}">`)
    : `<!doctype html>
<html lang="en" data-theme="${theme}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${safeTitle}</title>
<style>html,body{margin:0;padding:0;background:${bg};color:${fg};font-family:system-ui,-apple-system,sans-serif;}</style>
</head>
<body>${bodyHtml}</body>
</html>`;

  const csp =
    `sandbox; default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; ` +
    `img-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'; ` +
    `base-uri 'none'; frame-ancestors 'self'`;
  return { html, csp };
}
