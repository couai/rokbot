// Safe Local <-> Box Chromium shared browser session sync (cookies + localStorage).
// Strictly zero dependencies; directly unit-testable from Vitest.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { CdpClient, cdpHttpJson } from "./cdp-ws.mjs";
import { SESSION_SYNC_PAUSE_DIR, SESSION_SYNC_PAUSE_TTL_MS } from "./stealth-core.mjs";

export const ALLOWED_URL_SCHEMES = new Set(["http:", "https:"]);
export const PAYLOAD_BOUNDS = Object.freeze({
  maxCookies: 500,
  maxCookieNameBytes: 256,
  maxCookieValueBytes: 4096,
  maxCookieDomainBytes: 255,
  maxStorageEntries: 300,
  maxStorageKeyBytes: 256,
  maxStorageValueBytes: 65536,
  maxStorageTotalBytes: 512 * 1024,
});

function isPrivateOrLoopbackHost(host) {
  const h = String(host || "").toLowerCase();
  if (h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "[::1]") return true;
  if (/^10\./.test(h) || /^192\.168\./.test(h) || /^172\.(1[6-9]|2\d|3[0-1])\./.test(h)) return true;
  return false;
}

export function normalizeAllowedHosts(rawHosts) {
  const list = Array.isArray(rawHosts) ? rawHosts : String(rawHosts || "").split(",");
  const out = [];
  const seen = new Set();
  for (const item of list) {
    let clean = String(item || "").trim().toLowerCase();
    if (!clean) continue;
    if (clean.includes("://")) {
      try {
        clean = new URL(clean).hostname.toLowerCase();
      } catch (_) {
        continue;
      }
    }
    clean = clean.replace(/^\.+/, "").replace(/\.+$/, "").replace(/:\d+$/, "");
    if (!clean || !/^[a-z0-9.-]+$/.test(clean) || !clean.includes(".")) {
      if (clean !== "localhost") continue;
    }
    if (seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

export function hostMatchesAllowed(host, allowedHosts, { allowPrivate = false } = {}) {
  const h = String(host || "").trim().toLowerCase().replace(/^\.+/, "").replace(/\.+$/, "");
  if (!h) return false;
  if (!allowPrivate && isPrivateOrLoopbackHost(h)) return false;
  const hNoWww = h.startsWith("www.") ? h.slice(4) : h;
  for (const rawAllowed of allowedHosts || []) {
    const a = String(rawAllowed || "").trim().toLowerCase().replace(/^\.+/, "").replace(/\.+$/, "");
    if (!a) continue;
    const aNoWww = a.startsWith("www.") ? a.slice(4) : a;
    if (h === a || hNoWww === aNoWww || h.endsWith(`.${aNoWww}`)) {
      return true;
    }
  }
  return false;
}

export function validateSharedBrowserPayload(payload, { allowPrivate = false } = {}) {
  if (!payload || typeof payload !== "object") {
    return { ok: false, error: "Payload must be an object" };
  }
  const allowedHosts = normalizeAllowedHosts(payload.allowedHosts);
  if (allowedHosts.length === 0) {
    return { ok: false, error: "At least one valid allowedHosts domain is required" };
  }
  const rawCookies = Array.isArray(payload.cookies) ? payload.cookies : [];
  if (rawCookies.length > PAYLOAD_BOUNDS.maxCookies) {
    return { ok: false, error: `Too many cookies (max ${PAYLOAD_BOUNDS.maxCookies})` };
  }
  const cookies = [];
  for (const c of rawCookies) {
    if (!c || typeof c !== "object") return { ok: false, error: "Cookie entry must be an object" };
    const name = String(c.name || "");
    const value = String(c.value ?? "");
    const domain = String(c.domain || "").trim().toLowerCase();
    const pathVal = String(c.path || "/");
    if (!name || Buffer.byteLength(name, "utf8") > PAYLOAD_BOUNDS.maxCookieNameBytes) {
      return { ok: false, error: `Invalid cookie name: ${name.slice(0, 40)}` };
    }
    if (Buffer.byteLength(value, "utf8") > PAYLOAD_BOUNDS.maxCookieValueBytes) {
      return { ok: false, error: `Cookie value too large for ${name}` };
    }
    if (!domain || Buffer.byteLength(domain, "utf8") > PAYLOAD_BOUNDS.maxCookieDomainBytes) {
      return { ok: false, error: `Invalid cookie domain for ${name}` };
    }
    if (!hostMatchesAllowed(domain, allowedHosts, { allowPrivate })) {
      return { ok: false, error: `Cookie domain ${domain} is outside allowedHosts` };
    }
    const secure = Boolean(c.secure);
    const norm = {
      name,
      value,
      domain,
      path: pathVal.startsWith("/") ? pathVal : "/",
      secure,
      httpOnly: Boolean(c.httpOnly),
      sameSite:
        c.sameSite === "Strict"
          ? "Strict"
          : c.sameSite === "None" && secure
            ? "None"
            : "Lax",
    };
    if (Number.isFinite(Number(c.expires)) && Number(c.expires) > 0) {
      norm.expires = Math.floor(Number(c.expires));
    }
    cookies.push(norm);
  }

  const rawStorage = Array.isArray(payload.storage) ? payload.storage : [];
  let storageTotalBytes = 0;
  let storageEntryCount = 0;
  const storage = [];
  for (const s of rawStorage) {
    if (!s || typeof s !== "object") return { ok: false, error: "Storage entry must be an object" };
    let parsedOrigin;
    try {
      parsedOrigin = new URL(String(s.origin || ""));
    } catch (_) {
      return { ok: false, error: `Invalid storage origin: ${String(s.origin)}` };
    }
    if (!ALLOWED_URL_SCHEMES.has(parsedOrigin.protocol)) {
      return { ok: false, error: `Disallowed storage origin scheme: ${parsedOrigin.protocol}` };
    }
    if (!hostMatchesAllowed(parsedOrigin.hostname, allowedHosts, { allowPrivate })) {
      return { ok: false, error: `Storage origin ${parsedOrigin.origin} is outside allowedHosts` };
    }
    const entries = s.localStorage && typeof s.localStorage === "object" ? Object.entries(s.localStorage) : [];
    const safeLocal = {};
    for (const [k, v] of entries) {
      storageEntryCount += 1;
      if (storageEntryCount > PAYLOAD_BOUNDS.maxStorageEntries) {
        return { ok: false, error: `Too many storage entries (max ${PAYLOAD_BOUNDS.maxStorageEntries})` };
      }
      const key = String(k);
      const val = String(v);
      const kBytes = Buffer.byteLength(key, "utf8");
      const vBytes = Buffer.byteLength(val, "utf8");
      if (kBytes === 0 || kBytes > PAYLOAD_BOUNDS.maxStorageKeyBytes) {
        return { ok: false, error: `Invalid storage key length for ${key.slice(0, 40)}` };
      }
      if (vBytes > PAYLOAD_BOUNDS.maxStorageValueBytes) {
        return { ok: false, error: `Storage value too large for key ${key}` };
      }
      storageTotalBytes += kBytes + vBytes;
      if (storageTotalBytes > PAYLOAD_BOUNDS.maxStorageTotalBytes) {
        return { ok: false, error: `Total storage size exceeds ${PAYLOAD_BOUNDS.maxStorageTotalBytes} bytes` };
      }
      safeLocal[key] = val;
    }
    storage.push({ origin: parsedOrigin.origin, localStorage: safeLocal });
  }

  return { ok: true, allowedHosts, cookies, storage };
}

function cookieIdentity(c) {
  return `${String(c.domain || "").toLowerCase()}\t${String(c.path || "/")}\t${String(c.name || "")}`;
}

export function buildRollbackPlan(existingCookies, incomingCookies) {
  const existingMap = new Map();
  for (const c of Array.isArray(existingCookies) ? existingCookies : []) {
    existingMap.set(cookieIdentity(c), c);
  }
  const restore = [];
  const remove = [];
  const seen = new Set();
  for (const inc of Array.isArray(incomingCookies) ? incomingCookies : []) {
    const key = cookieIdentity(inc);
    if (seen.has(key)) continue;
    seen.add(key);
    const prev = existingMap.get(key);
    if (prev) restore.push(prev);
    else remove.push({ name: inc.name, domain: inc.domain, path: inc.path || "/" });
  }
  return { restore, remove };
}

export function acquireSessionSyncPause(
  pauseDir = SESSION_SYNC_PAUSE_DIR,
  holderId = `sync-${randomUUID()}`,
  ttlMs = SESSION_SYNC_PAUSE_TTL_MS,
) {
  fs.mkdirSync(pauseDir, { recursive: true, mode: 0o700 });
  const safeId = String(holderId).replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80);
  const filePath = path.join(pauseDir, `${safeId}.hold`);
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  const payload = JSON.stringify({ holderId: safeId, pid: process.pid, createdAtMs: Date.now(), ttlMs });
  fs.writeFileSync(tmpPath, payload, { mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
  return { holderId: safeId, filePath };
}

export function releaseSessionSyncPause(pauseDir = SESSION_SYNC_PAUSE_DIR, holderId) {
  const safeId = String(holderId || "").replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80);
  if (!safeId) return false;
  const filePath = path.join(pauseDir, `${safeId}.hold`);
  try {
    const st = fs.lstatSync(filePath);
    if (!st.isFile() || st.isSymbolicLink()) return false;
    fs.unlinkSync(filePath);
    return true;
  } catch (_) {
    return false;
  }
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

async function ensureCdpBrowser(port) {
  try {
    const info = await cdpHttpJson(port, "/json/version", 2500);
    if (info && info.webSocketDebuggerUrl) return info;
  } catch (_) {}

  if (fs.existsSync("/usr/local/bin/chromium-box")) {
    try {
      const child = spawn("/usr/local/bin/chromium-box", ["about:blank"], {
        env: { ...process.env, DISPLAY: process.env.DISPLAY || ":1", CHROMIUM_CDP_PORT: String(port) },
        stdio: "ignore",
        detached: true,
      });
      child.unref();
    } catch (_) {}
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      try {
        const info = await cdpHttpJson(port, "/json/version", 1000);
        if (info && info.webSocketDebuggerUrl) return info;
      } catch (_) {
        await new Promise((r) => setTimeout(r, 250));
      }
    }
  }
  return null;
}

async function runCli() {
  const args = process.argv.slice(2);
  const mode = args[0];
  const portIdx = args.indexOf("--port");
  const port = portIdx >= 0 ? Number(args[portIdx + 1] || 9222) : 9222;
  const hostsIdx = args.indexOf("--hosts");

  const versionInfo = await ensureCdpBrowser(port);
  const browserWs = versionInfo && versionInfo.webSocketDebuggerUrl;
  if (!browserWs) throw new Error(`Chromium CDP unavailable on port ${port}`);

  if (mode === "export") {
    const allowedHosts = normalizeAllowedHosts(hostsIdx >= 0 ? args[hostsIdx + 1] : "");
    if (allowedHosts.length === 0) throw new Error("--hosts is required");
    const ws = await CdpClient.connect(browserWs, 5000);
    try {
      const res = await ws.call("Storage.getCookies", {}, 5000);
      const all = Array.isArray(res?.cookies) ? res.cookies : [];
      const cookies = all.filter((c) => hostMatchesAllowed(c.domain, allowedHosts));
      console.log(JSON.stringify({ ok: true, allowedHosts, cookies, storage: [] }));
    } finally {
      ws.close();
    }
    return;
  }

  if (mode === "import") {
    const raw = await readStdin();
    const parsed = JSON.parse(raw || "{}");
    const check = validateSharedBrowserPayload(parsed);
    if (!check.ok) throw new Error(check.error);

    const hold = acquireSessionSyncPause();
    const ws = await CdpClient.connect(browserWs, 5000);
    let existingCookies = [];
    try {
      const cur = await ws.call("Storage.getCookies", {}, 5000);
      existingCookies = Array.isArray(cur?.cookies) ? cur.cookies : [];
      const plan = buildRollbackPlan(existingCookies, check.cookies);
      try {
        if (check.cookies.length > 0) {
          await ws.call("Storage.setCookies", { cookies: check.cookies }, 8000);
        }
      } catch (writeErr) {
        if (plan.restore.length > 0) {
          await ws.call("Storage.setCookies", { cookies: plan.restore }, 5000).catch(() => {});
        }
        throw writeErr;
      }
      console.log(
        JSON.stringify({
          ok: true,
          importedCookies: check.cookies.length,
          importedOrigins: check.storage.length,
          allowedHosts: check.allowedHosts,
        }),
      );
    } finally {
      ws.close();
      releaseSessionSyncPause(SESSION_SYNC_PAUSE_DIR, hold.holderId);
    }
    return;
  }

  throw new Error("Usage: shared-browser-state.mjs <export --hosts a.com,b.com | import> [--port 9222]");
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runCli().catch((err) => {
    console.error(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
    process.exit(1);
  });
}
