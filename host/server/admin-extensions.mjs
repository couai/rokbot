import { check, jsonBody, sendJson, HttpError } from './security.mjs';
import { pluginAdmin } from './plugins-api.mjs';
import { webhookAdmin } from './webhooks-api.mjs';
import { sharingAdmin } from './sharing-api.mjs';
import { federationAdmin } from './federation-api.mjs';
import { mediaAdmin } from './media-api.mjs';
import { promptAdmin } from './prompt-api.mjs';
import { BoxProviderError, listBoxProviderKinds, redactBoxSecrets } from '../runtime/box-provider.mjs';

function sendBoxError(response, error) {
  if (error instanceof BoxProviderError) {
    sendJson(response, error.status ?? 400, {
      error: redactBoxSecrets(error.message),
      code: error.code,
      ...(error.boxId ? { boxId: error.boxId } : {}),
      ...(error.boxStatus ? { boxStatus: error.boxStatus } : {}),
    });
    return true;
  }
  throw error;
}

async function boxesAdmin(request, response, path, executionNode) {
  const registry = executionNode?.boxRegistry;
  if (!registry) return false;
  const method = request.method;

  if (path === '/admin/api/boxes') {
    if (method === 'GET') {
      const boxes = registry.list();
      sendJson(response, 200, {
        boxes,
        providerKinds: listBoxProviderKinds(),
        bindings: registry.listBotBindings(),
        // A bot with no explicit binding follows this box; the console shows it as 全局默认.
        defaultBoxId: boxes.find(box => box.isDefault === true)?.id ?? null,
      });
      return true;
    }
    if (method === 'POST') {
      try {
        const created = await registry.add(await jsonBody(request));
        sendJson(response, 201, created);
      } catch (error) { sendBoxError(response, error); }
      return true;
    }
    throw new HttpError(405, 'Method not allowed');
  }

  const boxMatch = /^\/admin\/api\/boxes\/([A-Za-z0-9][A-Za-z0-9._-]{0,63})(?:\/(default|test))?$/.exec(path);
  if (boxMatch) {
    const [, id, action] = boxMatch;
    try {
      if (!action) {
        if (method === 'GET') {
          const found = registry.get(id);
          if (!found) throw new HttpError(404, `Box "${id}" not found`);
          sendJson(response, 200, found);
          return true;
        }
        if (method === 'PUT' || method === 'PATCH') {
          sendJson(response, 200, await registry.update(id, await jsonBody(request)));
          return true;
        }
        if (method === 'DELETE') {
          sendJson(response, 200, await registry.remove(id));
          return true;
        }
        throw new HttpError(405, 'Method not allowed');
      }
      if (action === 'default' && method === 'POST') {
        sendJson(response, 200, await registry.setDefault(id));
        return true;
      }
      if (action === 'test' && method === 'POST') {
        sendJson(response, 200, await registry.test(id));
        return true;
      }
      throw new HttpError(405, 'Method not allowed');
    } catch (error) {
      return sendBoxError(response, error);
    }
  }

  const botMatch = /^\/admin\/api\/bots\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/box(?:\/(desktop|exec))?$/.exec(path);
  if (botMatch) {
    const [, botId, action] = botMatch;
    try {
      if (!action) {
        if (method === 'GET') {
          sendJson(response, 200, registry.resolveForBot(botId));
          return true;
        }
        if (method === 'PUT') {
          const body = await jsonBody(request);
          const updated = await registry.setBotBinding(botId, body?.executionBoxId);
          sendJson(response, 200, { ...updated, resolved: registry.resolveForBot(botId) });
          return true;
        }
        // DELETE clears the per-bot file *and* the registry entry, so the bot really follows the
        // global default again instead of keeping a stale executionBoxId in box-settings.json.
        if (method === 'DELETE') {
          const cleared = await registry.clearBotBinding(botId);
          sendJson(response, 200, { ...cleared, resolved: registry.resolveForBot(botId) });
          return true;
        }
        throw new HttpError(405, 'Method not allowed');
      }
      if (action === 'desktop' && method === 'POST') {
        const body = await jsonBody(request).catch(() => ({}));
        const result = await executionNode.boxRouter.requestDesktopForBot(botId, body ?? {});
        sendJson(response, 200, result);
        return true;
      }
      if (action === 'exec' && method === 'POST') {
        const body = await jsonBody(request);
        const result = await executionNode.boxRouter.execForBot(botId, body?.command, {
          cwd: body?.cwd,
          timeoutMs: body?.timeoutMs,
          requireBox: body?.requireBox === true,
          capability: body?.capability,
        });
        sendJson(response, 200, { ok: result.exitCode === 0, ...result });
        return true;
      }
      throw new HttpError(405, 'Method not allowed');
    } catch (error) {
      return sendBoxError(response, error);
    }
  }

  return false;
}

const adminOnlyMessage = '仅管理员可执行此操作，普通用户跟随上级配置';

function sendInherited(response, status, value, isAdmin) {
  if (!isAdmin) response.setHeader('x-rokbot-inherited-readonly', '1');
  const body = !isAdmin && value && typeof value === 'object' && !Array.isArray(value)
    ? { ...value, readOnly: true, inheritedFrom: 'host-admin' }
    : value;
  return sendJson(response, status, body);
}

/** Called after the common console authentication and mutation-origin checks. */
export async function adminExtensions(request, response, path, { harness, skills, executionNode, plugins, webhooks, verifyAgent, sharing, federation, mediaSettings, webSettings, webServices, prompts, isAdmin = true, userId = 'default', canAccessAgent = null }) {
  const method = request.method;
  if (path.startsWith('/admin/api/plugins')) {
    check(isAdmin, 403, adminOnlyMessage);
    if (await pluginAdmin(request, response, path, plugins)) return true;
  }
  if (await webhookAdmin(request, response, path, webhooks, verifyAgent, { isAdmin, userId, canAccessAgent })) return true;
  if (path.startsWith('/admin/api/sharing')) {
    check(isAdmin, 403, adminOnlyMessage);
    if (await sharingAdmin(request, response, path, sharing)) return true;
  }
  if (path.startsWith('/admin/api/federation')) {
    check(isAdmin, 403, adminOnlyMessage);
    if (await federationAdmin(request, response, path, federation)) return true;
  }
  if (await mediaAdmin(request, response, path, { mediaSettings, webSettings, webServices, isAdmin })) return true;
  if (await promptAdmin(request, response, path, prompts, { isAdmin })) return true;
  if (await boxesAdmin(request, response, path, executionNode, { isAdmin })) return true;
  if (path === '/admin/api/execution') {
    check(isAdmin, 403, adminOnlyMessage);
    if (method === 'GET') { sendJson(response, 200, executionNode.publicConfig()); return true; }
    if (method === 'PUT') { sendJson(response, 200, await executionNode.save(await jsonBody(request))); return true; }
  }
  if (path === '/admin/api/execution/test' && method === 'POST') {
    check(isAdmin, 403, adminOnlyMessage);
    sendJson(response, 200, await executionNode.test(await jsonBody(request))); return true;
  }
  if (path === '/admin/api/execution/instabox' && method === 'POST') {
    // Onboarding hands an API key to an outside provider and replaces the execution node, so it is
    // administrator-only like /admin/api/execution itself; the console session check is not enough.
    check(isAdmin, 403, adminOnlyMessage);
    sendJson(response, 200, await executionNode.onboardInstabox(await jsonBody(request))); return true;
  }
  if (path === '/admin/api/harness') {
    if (method === 'GET') { sendInherited(response, 200, harness.current(), isAdmin); return true; }
    if (method === 'PUT') { check(isAdmin, 403, adminOnlyMessage); sendJson(response, 200, await harness.save(await jsonBody(request))); return true; }
  }
  if (!path.startsWith('/admin/api/skills')) return false;
  const match = /^\/admin\/api\/skills(?:\/([a-z][a-z0-9-]{0,63}))?$/.exec(path);
  if (!match) throw new HttpError(404, 'Skill not found');
  const id = match[1];
  if (method !== 'GET') check(isAdmin, 403, adminOnlyMessage);
  let result;
  if (method === 'GET') result = id ? skills.get(id, new URL(request.url, 'http://local').searchParams.get('version') || undefined) : skills.list();
  else if (method === 'POST' && !id) result = await skills.publish(await jsonBody(request, 15 * 1024 * 1024));
  else if (method === 'PATCH' && id) result = await skills.update(id, await jsonBody(request));
  else if (method === 'DELETE' && id) result = await skills.remove(id);
  else throw new HttpError(405, 'Method not allowed');
  sendInherited(response, method === 'POST' ? 201 : 200, result, isAdmin); return true;
}
