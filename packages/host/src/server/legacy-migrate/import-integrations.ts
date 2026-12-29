import { randomBytes } from 'node:crypto';
import { uuid } from '../../util/ids.js';
import { isPlainObject } from './bundle.js';
import type { LegacyImportContext } from './import-context.js';

export function importIntegrations(ctx: LegacyImportContext): void {
  const { deps, actorUserId, bundle, wants, conflictStrategy, now, restored, warnings, bumpSkip } = ctx;

  // Skills
  if (wants('skills')) {
    for (const sk of bundle.skills) {
      const name = String(sk.name ?? '').trim();
      if (!name) continue;
      const sid = typeof sk.id === 'string' && sk.id.trim() ? sk.id.trim() : `sk-${uuid().slice(0, 10)}`;
      const rawAgentId = typeof sk.agentId === 'string' ? sk.agentId : typeof sk.agent_id === 'string' ? sk.agent_id : null;
      const agentId = rawAgentId && deps.db.getAgentRecord(rawAgentId) ? rawAgentId : null;
      const exists = deps.db.db.prepare('SELECT id FROM skills WHERE id = ?').get(sid);
      if (exists && conflictStrategy === 'skip') {
        bumpSkip('skills');
        continue;
      }
      deps.db.db
        .prepare(
          `INSERT INTO skills (id, agent_id, name, description, content, published_by_user_id, published, created_at_ms, updated_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET name = excluded.name, description = excluded.description, content = excluded.content, updated_at_ms = excluded.updated_at_ms`,
        )
        .run(
          sid,
          agentId,
          name,
          String(sk.description ?? ''),
          String(sk.content ?? ''),
          actorUserId,
          sk.enabled === false ? 0 : 1,
          now,
          now,
        );
      restored.skills += 1;
    }
  }

  // Connectors & OAuth app credentials (vault-sealed by ConnectorsManager)
  if (wants('connectors')) {
    for (const c of bundle.connectors) {
      try {
        const id = typeof c.id === 'string' ? c.id : undefined;
        if (id && conflictStrategy === 'skip' && deps.connectors.getConnector(id)) {
          bumpSkip('connectors');
          continue;
        }
        const authObj = isPlainObject(c.auth) ? c.auth : {};
        const credsObj = isPlainObject(c.credentials) ? c.credentials : {};
        const installed = deps.connectors.installConnector({
          id,
          name: String(c.name ?? id ?? 'Connector'),
          kind: c.transport === 'stdio' ? 'mcp-stdio' : 'mcp-http',
          url: typeof c.url === 'string' ? c.url : '',
          enabled: c.enabled !== false,
          config: {
            customInstructions: typeof c.customInstructions === 'string' ? c.customInstructions : '',
            disabledTools: Array.isArray(c.disabledTools) ? c.disabledTools.map(String) : [],
          },
          auth: { ...authObj, ...credsObj },
          tools: Array.isArray(c.tools) ? (c.tools as Parameters<typeof deps.connectors.installConnector>[0]['tools']) : [],
        });
        if (credsObj && Object.keys(credsObj).length > 0 && installed.accounts.length === 0) {
          const accessToken = typeof credsObj.accessToken === 'string' ? credsObj.accessToken : typeof credsObj.token === 'string' ? credsObj.token : undefined;
          const apiKey = typeof credsObj.apiKey === 'string' ? credsObj.apiKey : undefined;
          if (accessToken || apiKey) {
            deps.connectors.addAccount(installed.id, {
              label: 'Migrated account',
              accessToken,
              apiKey,
              extraCredentials: credsObj,
              setDefault: true,
            });
          }
        }
        restored.connectors += 1;
      } catch (err) {
        warnings.push(`导入连接器失败: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  // Auto-approve rules
  if (wants('autoApproveRules')) {
    const existingRules = new Map(deps.connectors.listAutoApproveRules().map((r) => [r.id, r]));
    for (const r of bundle.autoApprove.rules) {
      const instruction = String(r.instruction ?? r.note ?? '').trim();
      if (!instruction) continue;
      const actionRaw = r.action ?? (Array.isArray(r.decisions) && r.decisions[0] === 'deny' ? 'block' : 'allow');
      const action = actionRaw === 'block' || actionRaw === 'ask' ? actionRaw : 'allow';
      const rid = typeof r.id === 'string' && r.id.trim() ? r.id.trim() : undefined;
      if (rid && existingRules.has(rid)) {
        if (conflictStrategy === 'skip') {
          bumpSkip('autoApproveRules');
          continue;
        }
        deps.connectors.updateAutoApproveRule(rid, {
          name: typeof r.name === 'string' ? r.name : instruction.slice(0, 64),
          enabled: r.enabled !== false,
          action,
          instruction,
          agentIds: Array.isArray(r.agentIds) ? r.agentIds.map(String) : undefined,
          toolNames: Array.isArray(r.toolNames) ? r.toolNames.map(String) : undefined,
          priority: typeof r.priority === 'number' ? r.priority : undefined,
        });
      } else {
        deps.connectors.createAutoApproveRule({
          name: typeof r.name === 'string' && r.name.trim() ? r.name.trim() : instruction.slice(0, 64),
          enabled: r.enabled !== false,
          action,
          instruction,
          agentIds: Array.isArray(r.agentIds) ? r.agentIds.map(String) : undefined,
          toolNames: Array.isArray(r.toolNames) ? r.toolNames.map(String) : undefined,
          priority: typeof r.priority === 'number' ? r.priority : 0,
        });
      }
      restored.autoApproveRules += 1;
    }
  }

  // Webhooks
  if (wants('webhooks')) {
    for (const h of bundle.webhooks) {
      const name = String(h.name ?? '').trim();
      if (!name) continue;
      const wid = typeof h.id === 'string' && h.id.trim() ? h.id.trim() : uuid();
      const rawAgentId = typeof h.agentId === 'string' ? h.agentId : null;
      const agentId = rawAgentId && deps.db.getAgentRecord(rawAgentId) ? rawAgentId : null;
      const existing = deps.db.db.prepare('SELECT id FROM webhooks WHERE id = ?').get(wid);
      if (existing && conflictStrategy === 'skip') {
        bumpSkip('webhooks');
        continue;
      }
      const secret =
        typeof h.secret === 'string' && h.secret
          ? h.secret
          : typeof h.key === 'string' && h.key
            ? h.key
            : randomBytes(24).toString('hex');
      deps.db.db
        .prepare(
          `INSERT INTO webhooks (id, agent_id, automation_id, name, target_url, secret, enabled, created_at_ms)
           VALUES (?, ?, NULL, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET name = excluded.name, target_url = excluded.target_url, secret = excluded.secret, enabled = excluded.enabled`,
        )
        .run(wid, agentId, name, String(h.targetUrl ?? ''), secret, h.enabled === false ? 0 : 1, now);
      restored.webhooks += 1;
    }
  }

  // Canvases
  if (wants('canvases')) {
    for (const c of bundle.canvases) {
      const cid = typeof c.id === 'string' && c.id.trim() ? c.id.trim() : uuid();
      const rawAgentId = typeof c.agentId === 'string' ? c.agentId : 'main';
      const targetAgentId = deps.db.getAgentRecord(rawAgentId) ? rawAgentId : deps.db.listAgentRecordsForUser(actorUserId, 'admin')[0]?.id;
      if (!targetAgentId) continue;
      const existing = deps.db.db.prepare('SELECT id FROM canvases WHERE id = ?').get(cid);
      if (existing && conflictStrategy === 'skip') {
        bumpSkip('canvases');
        continue;
      }
      const rawTitle = String(c.title ?? 'Canvas');
      let html = typeof c.html === 'string' ? c.html : '';
      if (!html.trim() && typeof c.bundleJs === 'string' && c.bundleJs.trim()) {
        const safeTitle = rawTitle.replace(/[<>&"]/g, (ch) =>
          ch === '<' ? '&lt;' : ch === '>' ? '&gt;' : ch === '&' ? '&amp;' : '&quot;',
        );
        const safeJs = c.bundleJs.replace(/<\/script>/gi, '<\\/script>');
        html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${safeTitle}</title>
<style>
  html,body{margin:0;padding:0;min-height:100vh;font-family:-apple-system,BlinkMacSystemFont,'PingFang SC','Microsoft YaHei',system-ui,sans-serif;}
  html[data-theme="dark"],html[data-theme="dark"] body{background:#141414;color:#F5F5F7;}
  html[data-theme="light"],html[data-theme="light"] body{background:#FCFCFC;color:#141414;}
</style>
</head>
<body>
<div id="root"></div>
<script>${safeJs}</script>
</body>
</html>`;
      }
      const sourceTsx = typeof c.sourceTsx === 'string' ? c.sourceTsx : null;
      const visibility = c.visibility === 'public' ? 'public' : 'private';
      const publicToken = typeof c.token === 'string' && c.token ? c.token : typeof c.publicToken === 'string' ? c.publicToken : null;
      deps.db.db
        .prepare(
          `INSERT INTO canvases (id, agent_id, user_id, title, html, visibility, public_token, source_tsx, created_at_ms, updated_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET title = excluded.title, html = excluded.html, visibility = excluded.visibility, source_tsx = excluded.source_tsx, updated_at_ms = excluded.updated_at_ms`,
        )
        .run(
          cid,
          targetAgentId,
          actorUserId,
          rawTitle,
          html,
          visibility,
          publicToken,
          sourceTsx,
          typeof c.createdAtMs === 'number' ? c.createdAtMs : now,
          now,
        );
      restored.canvases += 1;
    }
  }
}
