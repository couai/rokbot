import fs from 'node:fs';
import path from 'node:path';
import { defaultHome, ensurePrivateDir, expandHome, parseSimpleEnv, safeJsonParse, writePrivateFile } from './util.mjs';

export const DEFAULT_NATIVE_PORT = 18990;
export const DEFAULT_UPDATES_URL = 'https://updates.rokbot.cosfoc.com';
export const DEFAULT_TZ = 'Asia/Shanghai';

export function stateFilePath(home) {
  return path.join(home, 'rokbot.json');
}

export function envFilePath(home) {
  return path.join(home, '.env');
}

export function readState(home) {
  const file = stateFilePath(home);
  if (!fs.existsSync(file)) return null;
  const parsed = safeJsonParse(fs.readFileSync(file, 'utf8'), null);
  return parsed && typeof parsed === 'object' ? parsed : null;
}

export function writeState(home, state) {
  ensurePrivateDir(home);
  const next = {
    version: 2,
    updatedAt: new Date().toISOString(),
    ...state,
  };
  writePrivateFile(stateFilePath(home), `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

export function readInstanceEnv(home) {
  const file = envFilePath(home);
  if (!fs.existsSync(file)) return {};
  return parseSimpleEnv(fs.readFileSync(file, 'utf8'));
}

export function updateInstanceEnv(home, updates = {}) {
  for (const [k, v] of Object.entries(updates)) {
    if (!/^[A-Z_][A-Z0-9_]*$/.test(k)) {
      throw new Error(`Invalid env key: ${k}`);
    }
    if (v !== null && v !== undefined) {
      const strVal = String(v);
      if (/[\u0000-\u001f\u007f]/.test(strVal)) {
        throw new Error(`Env value for ${k} cannot contain control characters or newlines`);
      }
    }
  }
  const file = envFilePath(home);
  const existing = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const lines = existing ? existing.replace(/\r/g, '').split('\n') : [];
  if (lines.length && lines.at(-1) === '') lines.pop();
  const seen = new Set();
  const next = lines
    .map((line) => {
      const m = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line);
      if (!m || !(m[1] in updates)) return line;
      seen.add(m[1]);
      if (updates[m[1]] === undefined) return line;
      return updates[m[1]] === null ? null : `${m[1]}=${updates[m[1]]}`;
    })
    .filter((l) => l !== null);
  for (const [k, v] of Object.entries(updates)) {
    if (!seen.has(k) && v !== null && v !== undefined) {
      next.push(`${k}=${v}`);
    }
  }
  return writePrivateFile(file, `${next.join('\n')}\n`);
}

export function maskEnv(text) {
  return String(text || '')
    .split('\n')
    .map((line) => {
      const m = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line);
      if (!m) return line;
      const [, k, v] = m;
      if (!v) return line;
      if (/(PASSWORD|SECRET|TOKEN|KEY|AUTH|COOKIE)/i.test(k)) {
        return `${k}=<redacted>`;
      }
      return line;
    })
    .join('\n');
}

export function localOriginFromEnv(env = {}, state = null) {
  if (state?.url) return String(state.url).replace(/\/+$/, '');
  let host = (env.ROKBOT_LISTEN_ADDRESS || env.HOST || '127.0.0.1').replace(/^\[|\]$/g, '');
  if (host === '0.0.0.0' || host === '::') host = '127.0.0.1';
  if (host.includes(':')) host = `[${host}]`;
  const port = env.ROKBOT_PUBLIC_PORT || env.ROKBOT_PORT || env.PORT || state?.port || DEFAULT_NATIVE_PORT;
  return `http://${host}:${port}`;
}

export function resolveContext({ homeFlag, urlFlag, env = process.env } = {}) {
  const home = homeFlag ? path.resolve(expandHome(homeFlag)) : defaultHome(env);
  const state = readState(home);
  const instEnv = readInstanceEnv(home);
  const dataDir = instEnv.ROKBOT_DATA_DIR
    ? path.resolve(home, expandHome(instEnv.ROKBOT_DATA_DIR))
    : path.join(home, 'data');
  const explicitUrl = urlFlag || env.ROKBOT_HOST_URL || '';
  const origin = (explicitUrl || localOriginFromEnv(instEnv, state)).replace(/\/+$/, '');
  const mode = state?.mode || 'auto';
  return {
    home,
    state,
    env: instEnv,
    dataDir,
    origin,
    mode,
    publicUrl: (instEnv.ROKBOT_PUBLIC_URL || state?.publicUrl || origin).replace(/\/+$/, ''),
  };
}

export function renderNativeEnv({
  listen = '127.0.0.1',
  port = DEFAULT_NATIVE_PORT,
  publicUrl = '',
  boxMode = 'host',
  tz = DEFAULT_TZ,
  dataDir = './data',
  tailcatExternalDir = '',
} = {}) {
  const lines = [
    '# RokBot Native Host configuration (mode 600)',
    `HOST=${listen}`,
    `PORT=${port}`,
    `ROKBOT_LISTEN_ADDRESS=${listen}`,
    `ROKBOT_PUBLIC_PORT=${port}`,
    `ROKBOT_PUBLIC_URL=${publicUrl || `http://${listen === '0.0.0.0' ? '127.0.0.1' : listen}:${port}`}`,
    `ROKBOT_DATA_DIR=${dataDir}`,
    `ROKBOT_BOX_MODE=${boxMode}`,
    `ROKBOT_DEMO_LLM=0`,
    `TZ=${tz}`,
  ];
  if (tailcatExternalDir) {
    lines.push(`ROKBOT_TAILCAT_EXTERNAL_DIR=${tailcatExternalDir}`);
  }
  return `${lines.join('\n')}\n`;
}

export const DEFAULT_HOST_IMAGE = 'ghcr.io/hongfaqiu/rokbot-host:latest';
export const DEFAULT_BOX_IMAGE = 'ghcr.io/hongfaqiu/rokbot-box:latest';

function yamlDoubleQuote(value) {
  return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function assertComposeScalar(name, value) {
  const s = value === undefined || value === null ? '' : String(value);
  if (/[\u0000-\u001f\u007f]/.test(s)) {
    throw new Error(`${name} 不能包含控制字符或换行符`);
  }
  return s;
}

function yamlScalar(value) {
  const s = String(value);
  if (
    /^[A-Za-z0-9._/:@+-]+$/.test(s) &&
    !s.startsWith('-') &&
    !s.startsWith('+') &&
    !s.startsWith('@') &&
    !/^(?:true|false|null|yes|no|on|off|~)$/i.test(s) &&
    !/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(s)
  ) {
    return s;
  }
  return yamlDoubleQuote(s);
}

export function renderDockerCompose({
  port = DEFAULT_NATIVE_PORT,
  publicUrl = '',
  tz = DEFAULT_TZ,
  hostImage = DEFAULT_HOST_IMAGE,
  boxImage = DEFAULT_BOX_IMAGE,
  withDockerSock = true,
  tailcatPublicDir = '',
  boxContainer = 'rokbot-box',
} = {}) {
  const safePort = Number(port);
  if (!Number.isInteger(safePort) || safePort < 1 || safePort > 65535) {
    throw new Error('port 必须是 1-65535 之间的整数');
  }
  const safeBoxImage = assertComposeScalar('boxImage', boxImage);
  const safeHostImage = assertComposeScalar('hostImage', hostImage);
  const safeBoxContainer = assertComposeScalar('boxContainer', boxContainer);
  const safeTz = assertComposeScalar('tz', tz);
  const resolvedPublic = assertComposeScalar('publicUrl', publicUrl || `http://127.0.0.1:${safePort}`);
  const safeTailcatPublicDir = assertComposeScalar('tailcatPublicDir', tailcatPublicDir);
  const hostVolumes = ['      - host-data:/data'];
  if (withDockerSock) {
    hostVolumes.push('      - /var/run/docker.sock:/var/run/docker.sock');
  }
  if (safeTailcatPublicDir) {
    hostVolumes.push(`      - ${yamlDoubleQuote(`${safeTailcatPublicDir}:/tailcat-public:ro`)}`);
  }
  return `name: rokbot

services:
  box:
    image: ${yamlScalar(safeBoxImage)}
    container_name: ${yamlScalar(safeBoxContainer)}
    environment:
      BOXD_TOKEN: \${BOXD_TOKEN}
      BOXD_SCREEN_GEOMETRY: \${BOXD_SCREEN_GEOMETRY:-1280x800}
      BOXD_FS_ROOTS: /home/box:/workspace:/tmp
      BOXD_FORK_MAX: \${BOXD_FORK_MAX:-8}
      TZ: ${yamlScalar(safeTz)}
    ports:
      - "127.0.0.1:13370:1337"
      - "127.0.0.1:13390:1339"
      - "127.0.0.1:16080:6080"
      - "127.0.0.1:16081:6081"
    volumes:
      - box-workspace:/workspace
      - box-home:/home/box
    shm_size: "1gb"
    healthcheck:
      test: ["CMD-SHELL", "curl -fsS http://127.0.0.1:1337/health >/dev/null || exit 1"]
      interval: 10s
      timeout: 3s
      start_period: 10s
      retries: 3
    restart: unless-stopped

  host:
    image: ${yamlScalar(safeHostImage)}
    container_name: rokbot-host
    depends_on:
      box:
        condition: service_healthy
    extra_hosts:
      - "host.docker.internal:host-gateway"
    ports:
      - "\${ROKBOT_BIND_IP:-0.0.0.0}:${safePort}:18990"
    environment:
      HOST: "0.0.0.0"
      PORT: "18990"
      TZ: ${yamlScalar(safeTz)}
      ROKBOT_DATA_DIR: /data
      ROKBOT_WEB_DIST: /app/web-dist
      ROKBOT_PUBLIC_URL: ${yamlScalar(resolvedPublic)}
      ROKBOT_WEB_PUBLIC_URL: ${yamlScalar(`${resolvedPublic}/web/`)}
      ROKBOT_BOX_MODE: local
      ROKBOT_BOX_CONTAINER: ${yamlScalar(safeBoxContainer)}
      ROKBOT_BOX_UPSTREAM_IMAGE: ${yamlScalar(safeBoxImage)}
      ROKBOT_BOX_EXEC_URL: http://box:1337
      ROKBOT_BOX_WINDOW_URL: http://box:1339
      ROKBOT_BOX_DESKTOP_VNC_URL: http://box:6080
      ROKBOT_BOX_VNC_URL: http://box:6081
      ROKBOT_BOX_TOKEN: \${BOXD_TOKEN}
      ROKBOT_DEMO_LLM: "0"
      ROKBOT_HOST_MEMORY_MOUNTS: "0"${safeTailcatPublicDir ? '\n      ROKBOT_TAILCAT_EXTERNAL_DIR: /tailcat-public' : ''}
    volumes:
${hostVolumes.join('\n')}
    restart: unless-stopped

volumes:
  box-workspace:
  box-home:
  host-data:
`;
}

export async function discoverLiveOrigin(preferredOrigin) {
  const candidates = Array.from(
    new Set(
      [
        preferredOrigin,
        process.env.ROKBOT_HOST_URL,
        'http://127.0.0.1:18990',
        'http://127.0.0.1:18080',
      ]
        .filter(Boolean)
        .map((u) => String(u).replace(/\/+$/, '')),
    ),
  );
  for (const url of candidates) {
    try {
      const res = await fetch(`${url}/health`, { signal: AbortSignal.timeout(1_200) });
      if (res.ok) {
        const body = await res.json().catch(() => ({}));
        if (body && body.ok) {
          return { origin: url, health: body };
        }
      }
    } catch {
      // try next candidate
    }
  }
  return null;
}
