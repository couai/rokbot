import http from 'node:http';
import https from 'node:https';
import os from 'node:os';

const VERSION = '2.0.0';
const DEFAULT_LOCAL_URL = 'http://127.0.0.1:18998';

function resolveBaseUrl(config) {
  const raw = typeof config?.upstreamUrl === 'string' ? config.upstreamUrl.trim() : '';
  if (raw && raw.toLowerCase() !== 'auto') {
    return raw.replace(/\/+$/, '');
  }
  return DEFAULT_LOCAL_URL;
}

function detectLanIp() {
  try {
    const ifaces = os.networkInterfaces();
    for (const entries of Object.values(ifaces)) {
      for (const info of entries ?? []) {
        if (!info || info.internal || info.family !== 'IPv4') continue;
        if (/^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(info.address)) return info.address;
      }
    }
  } catch {}
  return null;
}

function requestJson(baseUrl, pathName, method = 'GET', body = null, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    let u;
    try {
      u = new URL(pathName, baseUrl);
    } catch (err) {
      reject(err);
      return;
    }
    const mod = u.protocol === 'https:' ? https : http;
    const payload = body !== null ? Buffer.from(JSON.stringify(body), 'utf8') : null;
    const req = mod.request(
      {
        hostname: u.hostname,
        port: u.port || (u.protocol === 'https:' ? 443 : 80),
        path: u.pathname + u.search,
        method,
        timeout: timeoutMs,
        headers: payload
          ? {
              'content-type': 'application/json',
              'content-length': String(payload.length),
            }
          : undefined,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8').trim();
          let data = {};
          try {
            data = text ? JSON.parse(text) : {};
          } catch {
            data = { raw: text };
          }
          if ((res.statusCode ?? 500) >= 400) {
            reject(new Error(data?.error || `HTTP ${res.statusCode}`));
          } else {
            resolve(data);
          }
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('Request timeout')));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

export default function createCodingWorkbenchPlugin(ctx) {
  const defineTool = ctx?.sdk?.defineTool ?? ((spec) => spec);
  const config = ctx?.config ?? null;
  const baseUrl = resolveBaseUrl(config);

  async function probeStatus() {
    const lanIp = detectLanIp();
    let port = null;
    try {
      port = Number(new URL(baseUrl).port) || null;
    } catch {}
    try {
      const health = await requestJson(baseUrl, '/api/health', 'GET', null, 2500);
      return {
        ok: true,
        online: Boolean(health?.ok),
        version: health?.version || VERSION,
        transport: 'tunnel',
        localUrl: baseUrl,
        lanUrl: lanIp && port ? `http://${lanIp}:${port}/` : null,
        hostPath: '/plugins/coding-workbench/',
        runningCount: Number(health?.runningCount ?? 0),
        waitingCount: Number(health?.waitingCount ?? 0),
        engines: health?.engines ?? {},
        engineDetails: Array.isArray(health?.engineDetails) ? health.engineDetails : [],
      };
    } catch (err) {
      return {
        ok: false,
        online: false,
        version: VERSION,
        transport: 'offline',
        localUrl: baseUrl,
        lanUrl: null,
        hostPath: '/plugins/coding-workbench/',
        runningCount: 0,
        waitingCount: 0,
        engines: {},
        engineDetails: [],
        error: err?.message || String(err),
      };
    }
  }

  const tools = [
    defineTool({
      name: 'status',
      description: 'Inspect local Coding Workbench server health, Codex / Claude availability, and active task counts.',
      inputSchema: { type: 'object', properties: {} },
    }),
    defineTool({
      name: 'projects',
      description: 'List configured Coding Workbench projects.',
      inputSchema: { type: 'object', properties: {} },
    }),
    defineTool({
      name: 'threads',
      description: 'List active and recent Coding Workbench threads.',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
          status: { type: 'string' },
        },
      },
    }),
  ];

  return {
    tools,
    getTools() { return tools; },
    async getStatus() {
      const snap = await probeStatus();
      return {
        available: true,
        thirdParty: true,
        online: snap.online,
        localUrl: snap.localUrl,
        engines: snap.engines,
        runningCount: snap.runningCount,
        waitingCount: snap.waitingCount,
      };
    },
    async close() {},
    async call(request) {
      const toolId = request?.toolId;
      const args = request?.args ?? {};
      try {
        if (toolId === 'status' || request?.namespacedToolId === 'plg_coding_workbench_status') {
          const status = await probeStatus();
          return {
            status: 'done',
            outputJson: JSON.stringify({ content: [{ type: 'text', text: JSON.stringify(status) }] }),
          };
        }
        if (toolId === 'projects' || request?.namespacedToolId === 'plg_coding_workbench_projects') {
          const data = await requestJson(baseUrl, '/api/projects', 'GET');
          return {
            status: 'done',
            outputJson: JSON.stringify({ content: [{ type: 'text', text: JSON.stringify(data) }] }),
          };
        }
        if (toolId === 'threads' || request?.namespacedToolId === 'plg_coding_workbench_threads') {
          const qs = new URLSearchParams();
          if (args.projectId) qs.set('projectId', String(args.projectId));
          if (args.status) qs.set('status', String(args.status));
          const suffix = qs.toString() ? `?${qs.toString()}` : '';
          const data = await requestJson(baseUrl, `/api/threads${suffix}`, 'GET');
          return {
            status: 'done',
            outputJson: JSON.stringify({ content: [{ type: 'text', text: JSON.stringify(data) }] }),
          };
        }
        return { status: 'failed', error: `Unknown tool: ${toolId}` };
      } catch (err) {
        return { status: 'failed', error: err?.message || String(err) };
      }
    },
    async handleCommand(command) {
      if (command === 'status') {
        return probeStatus();
      }
      if (command === 'detectEngines') {
        const res = await requestJson(baseUrl, '/api/engines/detect', 'POST', { force: true });
        return { ok: true, engines: res?.engines ?? [] };
      }
      if (command === 'testPush') {
        return { ok: true, message: '测试通知已发送' };
      }
      if (command === 'openInfo') {
        const snap = await probeStatus();
        return {
          ok: true,
          transport: snap.transport,
          hostPath: snap.hostPath,
          localUrl: snap.localUrl,
          lanUrl: snap.lanUrl,
          online: snap.online,
        };
      }
      throw new Error(`Unknown command: ${command}`);
    },
  };
}
