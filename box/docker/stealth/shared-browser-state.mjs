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

function parseIPv4Octets(raw) {
  const parts = String(raw || "").split(".");
  if (parts.length < 1 || parts.length > 4) return null;
  const nums = [];
  for (const part of parts) {
    if (!part) return null;
    let val;
    if (/^0x[0-9a-f]+$/i.test(part)) {
      val = Number.parseInt(part.slice(2), 16);
    } else if (/^0[0-7]+$/.test(part)) {
      val = Number.parseInt(part.slice(1), 8);
    } else if (/^(?:0|[1-9]\d*)$/.test(part)) {
      val = Number.parseInt(part, 10);
    } else {
      return null;
    }
    if (!Number.isFinite(val) || val < 0) return null;
    nums.push(val);
  }
  if (nums.length === 1) {
    const v = nums[0];
    if (v > 0xffffffff) return null;
    return [(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff];
  }
  if (nums.length === 2) {
    if (nums[0] > 0xff || nums[1] > 0xffffff) return null;
    return [nums[0], (nums[1] >>> 16) & 0xff, (nums[1] >>> 8) & 0xff, nums[1] & 0xff];
  }
  if (nums.length === 3) {
    if (nums[0] > 0xff || nums[1] > 0xff || nums[2] > 0xffff) return null;
    return [nums[0], nums[1], (nums[2] >>> 8) & 0xff, nums[2] & 0xff];
  }
  if (nums.some((n) => n > 0xff)) return null;
  return nums;
}

function isPrivateIPv4Octets(octets) {
  if (!octets || octets.length !== 4) return false;
  const [a, b] = octets;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  return false;
}

function parseIPv6Words(raw) {
  const halves = String(raw || "").split("::");
  if (halves.length > 2) return null;

  const parseSide = (side, allowEmbeddedV4) => {
    if (!side) return [];
    const tokens = side.split(":");
    const words = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (!tok) return null;
      if (tok.includes(".")) {
        if (!allowEmbeddedV4 || i !== tokens.length - 1) return null;
        const v4 = parseIPv4Octets(tok);
        if (!v4) return null;
        words.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(tok)) return null;
        words.push(Number.parseInt(tok, 16));
      }
    }
    return words;
  };

  if (halves.length === 1) {
    const words = parseSide(halves[0], true);
    return words && words.length === 8 ? words : null;
  }

  const left = parseSide(halves[0], false);
  const right = parseSide(halves[1], true);
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array(missing).fill(0), ...right];
}

export function isPrivateOrLoopbackHost(host) {
  let h = String(host || "").trim().toLowerCase().replace(/^\.+/, "").replace(/\.+$/, "");
  if (!h) return false;
  if (h.startsWith("[") && h.endsWith("]")) {
    h = h.slice(1, -1);
  }
  const zoneIdx = h.indexOf("%");
  if (zoneIdx >= 0) {
    h = h.slice(0, zoneIdx);
  }
  if (!h) return false;
  if (h === "localhost" || h.endsWith(".localhost")) return true;

  const v4 = parseIPv4Octets(h);
  if (v4) {
    return isPrivateIPv4Octets(v4);
  }

  if (h.includes(":")) {
    const words = parseIPv6Words(h);
    if (!words) return false;
    const allZeroPrefix = words[0] === 0 && words[1] === 0 && words[2] === 0 && words[3] === 0 && words[4] === 0;
    // ::1 (loopback) and :: (unspecified)
    if (allZeroPrefix && words[5] === 0 && words[6] === 0 && (words[7] === 0 || words[7] === 1)) {
      return true;
    }
    // fc00::/7 (unique local IPv6)
    if ((words[0] & 0xfe00) === 0xfc00) {
      return true;
    }
    // fe80::/10 (link-local IPv6)
    if ((words[0] & 0xffc0) === 0xfe80) {
      return true;
    }
    // IPv4-mapped (::ffff:0:0/96) and IPv4-compatible (::/96)
    if (allZeroPrefix && (words[5] === 0xffff || words[5] === 0)) {
      const embeddedV4 = [
        (words[6] >>> 8) & 0xff,
        words[6] & 0xff,
        (words[7] >>> 8) & 0xff,
        words[7] & 0xff,
      ];
      return isPrivateIPv4Octets(embeddedV4);
    }
  }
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

export function collectFrameOrigins(frameTree, allowedHosts, { allowPrivate = false } = {}) {
  const origins = [];
  const seen = new Set();
  const visit = (node) => {
    if (!node || typeof node !== "object") return;
    const frame = node.frame && typeof node.frame === "object" ? node.frame : node;
    for (const candidate of [frame.securityOrigin, frame.url]) {
      const raw = String(candidate || "").trim();
      if (!raw || raw === "null") continue;
      let parsed;
      try {
        parsed = new URL(raw);
      } catch (_) {
        continue;
      }
      if (!ALLOWED_URL_SCHEMES.has(parsed.protocol)) continue;
      if (!hostMatchesAllowed(parsed.hostname, allowedHosts, { allowPrivate })) continue;
      if (!seen.has(parsed.origin)) {
        seen.add(parsed.origin);
        origins.push(parsed.origin);
      }
    }
    if (Array.isArray(node.childFrames)) {
      for (const child of node.childFrames) visit(child);
    }
  };
  visit(frameTree);
  return origins;
}

export async function readPageLocalStorage(pageClient, allowedHosts, opts = {}) {
  const allowPrivate = Boolean(opts.allowPrivate);
  const seenOrigins = opts.seenOrigins || new Set();
  const budget = opts.budget || { entries: 0, totalBytes: 0 };

  await pageClient.call("Page.enable", {}, 3000).catch(() => {});
  const tree = await pageClient.call("Page.getResourceTree", {}, 4000).catch(() => null);
  const origins = tree && tree.frameTree
    ? collectFrameOrigins(tree.frameTree, allowedHosts, { allowPrivate })
    : [];

  if (origins.length === 0 && opts.targetUrl) {
    try {
      const parsed = new URL(String(opts.targetUrl));
      if (
        ALLOWED_URL_SCHEMES.has(parsed.protocol) &&
        hostMatchesAllowed(parsed.hostname, allowedHosts, { allowPrivate })
      ) {
        origins.push(parsed.origin);
      }
    } catch (_) {}
  }

  const candidateOrigins = origins.filter((o) => !seenOrigins.has(o));
  if (candidateOrigins.length === 0) return [];

  await pageClient.call("DOMStorage.enable", {}, 3000).catch(() => {});
  const out = [];
  for (const origin of candidateOrigins) {
    let res;
    try {
      res = await pageClient.call(
        "DOMStorage.getDOMStorageItems",
        { storageId: { securityOrigin: origin, isLocalStorage: true } },
        4000,
      );
    } catch (_) {
      continue;
    }
    const rawEntries = Array.isArray(res?.entries) ? res.entries : [];
    const safeLocal = {};
    for (const pair of rawEntries) {
      if (!Array.isArray(pair) || pair.length < 2) continue;
      const key = String(pair[0] ?? "");
      const val = String(pair[1] ?? "");
      const kBytes = Buffer.byteLength(key, "utf8");
      const vBytes = Buffer.byteLength(val, "utf8");
      if (kBytes === 0 || kBytes > PAYLOAD_BOUNDS.maxStorageKeyBytes) continue;
      if (vBytes > PAYLOAD_BOUNDS.maxStorageValueBytes) continue;
      if (budget.entries + 1 > PAYLOAD_BOUNDS.maxStorageEntries) break;
      if (budget.totalBytes + kBytes + vBytes > PAYLOAD_BOUNDS.maxStorageTotalBytes) break;
      budget.entries += 1;
      budget.totalBytes += kBytes + vBytes;
      safeLocal[key] = val;
    }
    seenOrigins.add(origin);
    if (Object.keys(safeLocal).length > 0) {
      out.push({ origin, localStorage: safeLocal });
    }
  }
  return out;
}

async function waitForPageOrigin(pageClient, origin, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const tree = await pageClient.call("Page.getResourceTree", {}, 1500).catch(() => null);
    const frameUrl = tree?.frameTree?.frame?.url || "";
    const secOrigin = tree?.frameTree?.frame?.securityOrigin || "";
    if (secOrigin === origin) return true;
    try {
      if (frameUrl && new URL(frameUrl).origin === origin) return true;
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

export async function writeOriginLocalStorage(pageClient, origin, localStorage, opts = {}) {
  const entries = localStorage && typeof localStorage === "object" ? Object.entries(localStorage) : [];
  if (entries.length === 0) {
    return { origin, written: 0, rollback: async () => {} };
  }

  await pageClient.call("Page.enable", {}, 3000).catch(() => {});
  if (opts.navigateIfMissing) {
    await pageClient.call("Page.navigate", { url: origin }, 8000);
    await waitForPageOrigin(pageClient, origin, opts.waitTimeoutMs ?? 4000);
  }
  await pageClient.call("DOMStorage.enable", {}, 3000).catch(() => {});

  const storageId = { securityOrigin: origin, isLocalStorage: true };
  const prevRes = await pageClient.call("DOMStorage.getDOMStorageItems", { storageId }, 4000).catch(() => ({ entries: [] }));
  const prevMap = new Map();
  for (const pair of Array.isArray(prevRes?.entries) ? prevRes.entries : []) {
    if (Array.isArray(pair) && pair.length >= 2) {
      prevMap.set(String(pair[0] ?? ""), String(pair[1] ?? ""));
    }
  }

  const appliedKeys = [];
  const rollback = async () => {
    for (const k of appliedKeys) {
      if (prevMap.has(k)) {
        await pageClient.call("DOMStorage.setDOMStorageItem", { storageId, key: k, value: prevMap.get(k) }, 3000).catch(() => {});
      } else {
        await pageClient.call("DOMStorage.removeDOMStorageItem", { storageId, key: k }, 3000).catch(() => {});
      }
    }
  };

  try {
    for (const [k, v] of entries) {
      await pageClient.call(
        "DOMStorage.setDOMStorageItem",
        { storageId, key: String(k), value: String(v) },
        4000,
      );
      appliedKeys.push(String(k));
    }
  } catch (err) {
    await rollback();
    throw err;
  }

  return { origin, written: appliedKeys.length, rollback };
}

function pageWsUrlForTargetId(browserWs, targetId) {
  const parsed = new URL(browserWs);
  return `${parsed.protocol}//${parsed.host}/devtools/page/${encodeURIComponent(targetId)}`;
}

async function listPageTargets({ port, browserWs, browserClient, httpJson = cdpHttpJson }) {
  if (port) {
    try {
      const list = await httpJson(port, "/json/list", 2500);
      if (Array.isArray(list)) {
        return list
          .filter((t) => t && t.type === "page" && (t.webSocketDebuggerUrl || t.id))
          .map((t) => ({
            id: t.id,
            url: t.url || "",
            webSocketDebuggerUrl: t.webSocketDebuggerUrl || pageWsUrlForTargetId(browserWs, t.id),
          }));
      }
    } catch (_) {}
  }
  if (browserClient) {
    const res = await browserClient.call("Target.getTargets", {}, 4000).catch(() => null);
    const infos = Array.isArray(res?.targetInfos) ? res.targetInfos : [];
    return infos
      .filter((t) => t && t.type === "page" && t.targetId)
      .map((t) => ({
        id: t.targetId,
        url: t.url || "",
        webSocketDebuggerUrl: pageWsUrlForTargetId(browserWs, t.targetId),
      }));
  }
  return [];
}

export async function exportSharedBrowserState({
  port = 9222,
  allowedHosts,
  allowPrivate = false,
  browserWs: browserWsOverride,
  httpJson = cdpHttpJson,
  connectWs = CdpClient.connect,
} = {}) {
  const normalizedHosts = normalizeAllowedHosts(allowedHosts);
  if (normalizedHosts.length === 0) throw new Error("--hosts is required");

  let browserWs = browserWsOverride;
  if (!browserWs) {
    const versionInfo = await ensureCdpBrowser(port);
    browserWs = versionInfo && versionInfo.webSocketDebuggerUrl;
  }
  if (!browserWs) throw new Error(`Chromium CDP unavailable on port ${port}`);

  const ws = await connectWs(browserWs, 5000);
  try {
    const res = await ws.call("Storage.getCookies", {}, 5000);
    const all = Array.isArray(res?.cookies) ? res.cookies : [];
    const cookies = all.filter((c) => hostMatchesAllowed(c.domain, normalizedHosts, { allowPrivate }));

    const storage = [];
    const seenOrigins = new Set();
    const budget = { entries: 0, totalBytes: 0 };
    const targets = await listPageTargets({ port, browserWs, browserClient: ws, httpJson });
    for (const target of targets) {
      let pageWs;
      try {
        pageWs = await connectWs(target.webSocketDebuggerUrl, 4000);
        const pageStorage = await readPageLocalStorage(pageWs, normalizedHosts, {
          allowPrivate,
          seenOrigins,
          budget,
          targetUrl: target.url,
        });
        storage.push(...pageStorage);
      } catch (_) {
        // Ignore transient/closed page target during export.
      } finally {
        if (pageWs) pageWs.close();
      }
    }

    return { ok: true, allowedHosts: normalizedHosts, cookies, storage };
  } finally {
    ws.close();
  }
}

export async function importSharedBrowserState({
  port = 9222,
  payload,
  allowPrivate = false,
  pauseDir = SESSION_SYNC_PAUSE_DIR,
  browserWs: browserWsOverride,
  httpJson = cdpHttpJson,
  connectWs = CdpClient.connect,
} = {}) {
  const check = validateSharedBrowserPayload(payload, { allowPrivate });
  if (!check.ok) throw new Error(check.error);

  let browserWs = browserWsOverride;
  if (!browserWs) {
    const versionInfo = await ensureCdpBrowser(port);
    browserWs = versionInfo && versionInfo.webSocketDebuggerUrl;
  }
  if (!browserWs) throw new Error(`Chromium CDP unavailable on port ${port}`);

  const hold = acquireSessionSyncPause(pauseDir);
  const ws = await connectWs(browserWs, 5000);
  const storageRollbacks = [];
  let cookiePlan = { restore: [], remove: [] };
  let cookiesApplied = false;

  try {
    const cur = await ws.call("Storage.getCookies", {}, 5000);
    const existingCookies = Array.isArray(cur?.cookies) ? cur.cookies : [];
    cookiePlan = buildRollbackPlan(existingCookies, check.cookies);

    if (check.cookies.length > 0) {
      await ws.call("Storage.setCookies", { cookies: check.cookies }, 8000);
      cookiesApplied = true;
    }

    let importedOrigins = 0;
    const storageEntries = check.storage.filter(
      (s) => s.localStorage && Object.keys(s.localStorage).length > 0,
    );

    if (storageEntries.length > 0) {
      const targets = await listPageTargets({ port, browserWs, browserClient: ws, httpJson });
      const originToTarget = new Map();
      for (const target of targets) {
        let pageWs;
        try {
          pageWs = await connectWs(target.webSocketDebuggerUrl, 4000);
          await pageWs.call("Page.enable", {}, 3000).catch(() => {});
          const tree = await pageWs.call("Page.getResourceTree", {}, 4000).catch(() => null);
          const origins = tree && tree.frameTree
            ? collectFrameOrigins(tree.frameTree, check.allowedHosts, { allowPrivate })
            : [];
          if (origins.length === 0 && target.url) {
            try {
              const u = new URL(target.url);
              if (ALLOWED_URL_SCHEMES.has(u.protocol) && hostMatchesAllowed(u.hostname, check.allowedHosts, { allowPrivate })) {
                origins.push(u.origin);
              }
            } catch (_) {}
          }
          for (const o of origins) {
            if (!originToTarget.has(o)) originToTarget.set(o, target);
          }
        } catch (_) {
        } finally {
          if (pageWs) pageWs.close();
        }
      }

      const pending = [];
      for (const entry of storageEntries) {
        const existingTarget = originToTarget.get(entry.origin);
        if (!existingTarget) {
          pending.push(entry);
          continue;
        }
        const pageWs = await connectWs(existingTarget.webSocketDebuggerUrl, 4000);
        try {
          const res = await writeOriginLocalStorage(pageWs, entry.origin, entry.localStorage, {
            navigateIfMissing: false,
          });
          storageRollbacks.push(res.rollback);
          importedOrigins += 1;
        } finally {
          pageWs.close();
        }
      }

      if (pending.length > 0) {
        const created = await ws.call("Target.createTarget", { url: "about:blank" }, 5000);
        const targetId = created?.targetId;
        if (!targetId) {
          throw new Error("Failed to create temporary page target for localStorage import");
        }
        let tempWsUrl = pageWsUrlForTargetId(browserWs, targetId);
        const refreshed = await listPageTargets({ port, browserWs, browserClient: ws, httpJson });
        const matched = refreshed.find((t) => t.id === targetId);
        if (matched?.webSocketDebuggerUrl) {
          tempWsUrl = matched.webSocketDebuggerUrl;
        }

        const tempPageWs = await connectWs(tempWsUrl, 5000);
        try {
          for (const entry of pending) {
            const res = await writeOriginLocalStorage(tempPageWs, entry.origin, entry.localStorage, {
              navigateIfMissing: true,
            });
            storageRollbacks.push(res.rollback);
            importedOrigins += 1;
          }
        } finally {
          tempPageWs.close();
          await ws.call("Target.closeTarget", { targetId }, 3000).catch(() => {});
        }
      }
    }

    return {
      ok: true,
      importedCookies: check.cookies.length,
      importedOrigins,
      allowedHosts: check.allowedHosts,
    };
  } catch (writeErr) {
    for (let i = storageRollbacks.length - 1; i >= 0; i -= 1) {
      await storageRollbacks[i]().catch(() => {});
    }
    if (cookiesApplied || cookiePlan.restore.length > 0) {
      if (cookiePlan.restore.length > 0) {
        await ws.call("Storage.setCookies", { cookies: cookiePlan.restore }, 5000).catch(() => {});
      }
      if (cookiePlan.remove.length > 0) {
        await ws.call("Network.deleteCookies", { cookies: cookiePlan.remove }, 5000).catch(() => {});
      }
    }
    throw writeErr;
  } finally {
    ws.close();
    releaseSessionSyncPause(pauseDir, hold.holderId);
  }
}

async function runCli() {
  const args = process.argv.slice(2);
  const mode = args[0];
  const portIdx = args.indexOf("--port");
  const port = portIdx >= 0 ? Number(args[portIdx + 1] || 9222) : 9222;
  const hostsIdx = args.indexOf("--hosts");

  if (mode === "export") {
    const rawHosts = hostsIdx >= 0 ? args[hostsIdx + 1] : "";
    const out = await exportSharedBrowserState({ port, allowedHosts: rawHosts });
    console.log(JSON.stringify(out));
    return;
  }

  if (mode === "import") {
    const raw = await readStdin();
    const parsed = JSON.parse(raw || "{}");
    const out = await importSharedBrowserState({ port, payload: parsed });
    console.log(JSON.stringify(out));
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
