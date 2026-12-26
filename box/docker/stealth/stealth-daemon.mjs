// Background stealth governor & cookie persistence daemon for RokBot Box Chromium.
// Strictly Node 18+ compatible, zero external dependencies.
// NEVER calls Runtime.enable on page targets (to avoid anti-bot CDP detection).
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";

import { CdpClient, cdpHttpJson } from "./cdp-ws.mjs";
import {
  buildCoherentUserAgentOverride,
  buildStealthInitScript,
  buildTimezoneLocaleCoherence,
  deriveLocaleForTimezone,
  filterRestorableCookies,
  isSessionSyncPaused,
  mergeCookiesForPersist,
  parseChromiumVersion,
  pickHardwareConcurrency,
} from "./stealth-core.mjs";

const STATE_PATH = process.env.ROKBOT_STEALTH_STATE_PATH || "/run/boxd/stealth-state.json";
const HOME_DIR = process.env.HOME || "/home/box";
const ROKBOT_DIR = path.join(HOME_DIR, ".rokbot");
const SEED_PATH = path.join(ROKBOT_DIR, "device-seed");
const COOKIES_DIR = path.join(ROKBOT_DIR, "cookies");
const POLL_INTERVAL_MS = 3000;
const COOKIE_SAVE_INTERVAL_MS = 15000;
const EGRESS_COOLDOWN_MS = 30 * 60 * 1000;

function readTextSafe(filePath) {
  try {
    return fs.readFileSync(filePath, "utf8").trim();
  } catch (_) {
    return "";
  }
}

function writeAtomic(filePath, content, mode = 0o644) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, content, { mode });
  fs.renameSync(tmp, filePath);
}

function ensureDeviceSeed() {
  const existing = readTextSafe(SEED_PATH);
  if (/^[0-9a-f]{64}$/i.test(existing)) return existing.toLowerCase();
  try {
    fs.mkdirSync(ROKBOT_DIR, { recursive: true });
    const seed = randomBytes(32).toString("hex");
    writeAtomic(SEED_PATH, `${seed}\n`, 0o600);
    return seed;
  } catch (_) {
    return createHash("sha256").update(os.hostname()).digest("hex");
  }
}

function detectChromiumVersion() {
  for (const bin of ["chromium", "chromium-browser", "google-chrome-stable", "google-chrome"]) {
    try {
      const out = execFileSync(bin, ["--version"], {
        encoding: "utf8",
        timeout: 3000,
        stdio: ["ignore", "pipe", "ignore"],
      });
      if (out && out.trim()) return out.trim();
    } catch (_) {}
  }
  return "Chromium 136.0.0.0";
}

function readActiveTimezone() {
  const runTz = readTextSafe("/run/boxd/timezone");
  if (runTz) return runTz;
  if (process.env.TZ && process.env.TZ.trim()) return process.env.TZ.trim();
  try {
    const link = fs.readlinkSync("/etc/localtime");
    const idx = link.indexOf("zoneinfo/");
    if (idx !== -1) return link.slice(idx + "zoneinfo/".length);
  } catch (_) {}
  const etcTz = readTextSafe("/etc/timezone");
  if (etcTz) return etcTz;
  return "UTC";
}

function fetchJson(url, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { timeout: timeoutMs, headers: { "User-Agent": "rokbot-stealth/1" } }, (res) => {
      const chunks = [];
      let total = 0;
      res.on("data", (c) => {
        total += c.length;
        if (total <= 65536) chunks.push(c);
      });
      res.on("end", () => {
        if ((res.statusCode || 500) >= 400) {
          reject(new Error(`HTTP ${res.statusCode}`));
          return;
        }
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        } catch (err) {
          reject(err);
        }
      });
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
  });
}

let lastEgressProbeMs = 0;
let cachedEgressGeo = null;

async function maybeProbeEgressGeo() {
  if (process.env.ROKBOT_EGRESS_TZ_SYNC !== "1") return null;
  const now = Date.now();
  if (now - lastEgressProbeMs < EGRESS_COOLDOWN_MS) return cachedEgressGeo;
  lastEgressProbeMs = now;
  try {
    const data = await fetchJson("https://ipwho.is/", 5000);
    if (data && data.success !== false && data.timezone && data.timezone.id) {
      cachedEgressGeo = {
        timeZone: String(data.timezone.id),
        country: String(data.country_code || "").toUpperCase(),
        ip: String(data.ip || ""),
      };
      return cachedEgressGeo;
    }
  } catch (_) {}
  try {
    const data = await fetchJson("https://ipinfo.io/json", 5000);
    if (data && data.timezone) {
      cachedEgressGeo = {
        timeZone: String(data.timezone),
        country: String(data.country || "").toUpperCase(),
        ip: String(data.ip || ""),
      };
      return cachedEgressGeo;
    }
  } catch (_) {}
  return cachedEgressGeo;
}

function buildState(egressGeo = null) {
  const enabled = process.env.ROKBOT_BROWSER_STEALTH !== "0";
  const seed = ensureDeviceSeed();
  const browserVersion = detectChromiumVersion();
  const parsed = parseChromiumVersion(browserVersion);
  const timezone = (egressGeo && egressGeo.timeZone) || readActiveTimezone();
  const localeInfo = deriveLocaleForTimezone(
    timezone,
    process.env.ROKBOT_BROWSER_LANG || "",
    (egressGeo && egressGeo.country) || "",
  );
  const hardwareConcurrency = pickHardwareConcurrency(seed, os.cpus().length || 4);
  const gpuMode = (process.env.ROKBOT_BROWSER_GPU_MODE || "swiftshader").trim().toLowerCase();
  const userAgentOverride = buildCoherentUserAgentOverride({
    browserVersion: parsed.full,
    arch: process.arch,
    locale: localeInfo.locale,
    acceptLanguage: localeInfo.acceptLanguage,
    platformVersion: os.release(),
  });

  const state = {
    enabled,
    version: parsed.full,
    majorVersion: parsed.major,
    arch: process.arch,
    timezone,
    locale: localeInfo.locale,
    acceptLanguage: localeInfo.acceptLanguage,
    languages: localeInfo.languages,
    hardwareConcurrency,
    gpuMode,
    webrtcPolicy: "disable_non_proxied_udp",
    egressSyncEnabled: process.env.ROKBOT_EGRESS_TZ_SYNC === "1",
    userAgentOverride,
    updatedAtMs: Date.now(),
  };
  return state;
}

function stateDigest(state) {
  return createHash("sha256")
    .update(
      JSON.stringify({
        enabled: state.enabled,
        timezone: state.timezone,
        locale: state.locale,
        acceptLanguage: state.acceptLanguage,
        hardwareConcurrency: state.hardwareConcurrency,
        ua: state.userAgentOverride.userAgent,
      }),
    )
    .digest("hex")
    .slice(0, 16);
}

function persistState(state) {
  try {
    writeAtomic(STATE_PATH, `${JSON.stringify(state, null, 2)}\n`, 0o644);
  } catch (err) {
    // Non-fatal when running without write access to /run/boxd
    if (process.env.ROKBOT_STEALTH_VERBOSE === "1") {
      console.error("[stealth-daemon] failed writing state:", err.message);
    }
  }
  return state;
}

function candidatePorts() {
  const ports = [9222];
  for (let p = 9232; p <= 9239; p += 1) {
    ports.push(p);
  }
  return ports;
}

function displayForPort(port) {
  const num = Number(port);
  return Math.max(1, num - 9221);
}

function cookieSeedPathForPort(port) {
  return path.join(COOKIES_DIR, `disp-${displayForPort(port)}.json`);
}

function readCookieSeed(port) {
  const p = cookieSeedPathForPort(port);
  try {
    const raw = fs.readFileSync(p, "utf8");
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed;
    if (parsed && Array.isArray(parsed.cookies)) return parsed.cookies;
    return [];
  } catch (_) {
    return [];
  }
}

function writeCookieSeed(port, cookies) {
  const p = cookieSeedPathForPort(port);
  fs.mkdirSync(COOKIES_DIR, { recursive: true, mode: 0o700 });
  const payload = {
    version: 1,
    display: displayForPort(port),
    updatedAtMs: Date.now(),
    count: cookies.length,
    cookies,
  };
  writeAtomic(p, `${JSON.stringify(payload, null, 2)}\n`, 0o600);
}

async function applyStealthToPage(target, state) {
  const ws = await CdpClient.connect(target.webSocketDebuggerUrl, 4000);
  try {
    await ws.call("Page.enable", undefined, 4000).catch(() => {});
    await ws.call("Emulation.setUserAgentOverride", state.userAgentOverride, 4000).catch(() => {});
    const coherence = buildTimezoneLocaleCoherence({
      timezone: state.timezone,
      preferredLocale: state.locale,
    });
    await ws.call("Emulation.setTimezoneOverride", { timezoneId: coherence.timezone }, 4000).catch(() => {});
    await ws.call("Emulation.setLocaleOverride", { locale: coherence.locale }, 4000).catch(() => {});
    await ws.call("Network.setExtraHTTPHeaders", { headers: { "Accept-Language": coherence.acceptLanguage } }, 4000).catch(() => {});
    await ws.call("Emulation.setHardwareConcurrencyOverride", { hardwareConcurrency: state.hardwareConcurrency }, 4000).catch(() => {});
    const initScript = buildStealthInitScript({
      languages: coherence.languages,
      hardwareConcurrency: state.hardwareConcurrency,
      platform: state.userAgentOverride.platform,
      deviceSeed: ensureDeviceSeed(),
      enableCanvasVariation: process.env.ROKBOT_CANVAS_VARIATION !== "0",
    });
    await ws.call("Page.addScriptToEvaluateOnNewDocument", { source: initScript }, 4000).catch(() => {});
  } finally {
    ws.close();
  }
}

async function syncCookiesForPort(port, { force = false } = {}) {
  if (!force && isSessionSyncPaused()) {
    return { port, ok: true, action: "paused", reason: "session_sync_hold" };
  }
  let versionInfo;
  try {
    versionInfo = await cdpHttpJson(port, "/json/version", 1500);
  } catch (_) {
    return { port, ok: false, reason: "cdp_unreachable" };
  }
  const browserWs = versionInfo && versionInfo.webSocketDebuggerUrl;
  if (!browserWs) {
    return { port, ok: false, reason: "no_browser_ws" };
  }

  const ws = await CdpClient.connect(browserWs, 5000);
  try {
    const res = await ws.call("Storage.getCookies", {}, 5000);
    const liveCookies = Array.isArray(res && res.cookies) ? res.cookies : [];
    const existingSeed = readCookieSeed(port);
    const nowSec = Date.now() / 1000;
    const merged = mergeCookiesForPersist(existingSeed, liveCookies, { nowSec });

    if (merged.action === "restore") {
      const toRestore = filterRestorableCookies(existingSeed, liveCookies, { nowSec });
      if (toRestore.length > 0) {
        await ws.call("Storage.setCookies", { cookies: toRestore }, 6000);
        return {
          port,
          ok: true,
          action: "restored",
          restoredCount: toRestore.length,
          liveCountBefore: liveCookies.length,
          seedFile: cookieSeedPathForPort(port),
        };
      }
      return { port, ok: true, action: "noop", reason: "nothing_to_restore", liveCount: liveCookies.length };
    }

    if (merged.action === "save" || (force && merged.cookies.length > 0)) {
      writeCookieSeed(port, merged.cookies);
      return {
        port,
        ok: true,
        action: "saved",
        savedCount: merged.cookies.length,
        seedFile: cookieSeedPathForPort(port),
      };
    }

    return { port, ok: true, action: "noop", reason: merged.reason, liveCount: liveCookies.length };
  } finally {
    ws.close();
  }
}

const appliedTargets = new Map(); // key: `${port}:${targetId}` -> digest
const lastCookieSync = new Map(); // port -> ms

async function runTick(state) {
  const digest = stateDigest(state);
  const now = Date.now();
  const seenKeys = new Set();

  for (const port of candidatePorts()) {
    let targets;
    try {
      targets = await cdpHttpJson(port, "/json/list", 1000);
    } catch (_) {
      continue;
    }
    if (!Array.isArray(targets)) continue;

    if (state.enabled) {
      for (const t of targets) {
        if (!t || t.type !== "page" || !t.webSocketDebuggerUrl || !t.id) continue;
        const key = `${port}:${t.id}`;
        seenKeys.add(key);
        if (appliedTargets.get(key) === digest) continue;
        try {
          await applyStealthToPage(t, state);
          appliedTargets.set(key, digest);
        } catch (_) {}
      }
    }

    const lastSync = lastCookieSync.get(port) || 0;
    if (now - lastSync >= COOKIE_SAVE_INTERVAL_MS || lastSync === 0) {
      try {
        await syncCookiesForPort(port);
        lastCookieSync.set(port, now);
      } catch (_) {}
    }
  }

  // Prune stale targets
  for (const k of Array.from(appliedTargets.keys())) {
    if (!seenKeys.has(k)) {
      appliedTargets.delete(k);
    }
  }
}

async function cmdCheck(port = 9222) {
  const state = persistState(buildState(null));
  let targets;
  try {
    targets = await cdpHttpJson(port, "/json/list", 2000);
  } catch (err) {
    console.log(JSON.stringify({ ok: false, port, error: `CDP unreachable: ${err.message}`, state }, null, 2));
    process.exit(1);
  }
  const pages = (Array.isArray(targets) ? targets : []).filter((t) => t.type === "page" && t.webSocketDebuggerUrl);
  if (pages.length === 0) {
    console.log(JSON.stringify({ ok: false, port, error: "No page targets found", state }, null, 2));
    process.exit(1);
  }
  const target = pages[0];
  if (state.enabled) {
    await applyStealthToPage(target, state).catch(() => {});
  }
  const ws = await CdpClient.connect(target.webSocketDebuggerUrl, 5000);
  try {
    // Intentionally does NOT call Runtime.enable — evaluates directly.
    const expr = `(() => {
      let webgl = null;
      try {
        const c = document.createElement("canvas");
        const gl = c.getContext("webgl") || c.getContext("experimental-webgl");
        if (gl) {
          const dbg = gl.getExtension("WEBGL_debug_renderer_info");
          webgl = {
            available: true,
            vendor: dbg ? gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR),
            renderer: dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER),
          };
        } else {
          webgl = { available: false };
        }
      } catch (e) {
        webgl = { available: false, error: String(e) };
      }
      return {
        url: location.href,
        webdriver: navigator.webdriver,
        userAgent: navigator.userAgent,
        platform: navigator.platform,
        languages: navigator.languages,
        hardwareConcurrency: navigator.hardwareConcurrency,
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        pluginsCount: navigator.plugins ? navigator.plugins.length : 0,
        hasChromeRuntime: Boolean(window.chrome && window.chrome.runtime),
        userAgentDataBrands: navigator.userAgentData ? navigator.userAgentData.brands : null,
        webgl,
      };
    })()`;
    const res = await ws.call("Runtime.evaluate", { expression: expr, returnByValue: true }, 6000);
    const probe = res && res.result ? res.result.value : null;
    console.log(JSON.stringify({ ok: Boolean(probe), port, stateDigest: stateDigest(state), probe }, null, 2));
  } finally {
    ws.close();
  }
}

async function cmdStatus() {
  const saved = readTextSafe(STATE_PATH);
  let state = null;
  if (saved) {
    try {
      state = JSON.parse(saved);
    } catch (_) {}
  }
  const cookieFiles = [];
  try {
    for (const f of fs.readdirSync(COOKIES_DIR)) {
      if (!f.endsWith(".json")) continue;
      const full = path.join(COOKIES_DIR, f);
      let count = 0;
      try {
        const j = JSON.parse(fs.readFileSync(full, "utf8"));
        count = Array.isArray(j.cookies) ? j.cookies.length : Array.isArray(j) ? j.length : 0;
      } catch (_) {}
      cookieFiles.push({ file: f, count });
    }
  } catch (_) {}
  const activePorts = [];
  for (const p of candidatePorts()) {
    try {
      const v = await cdpHttpJson(p, "/json/version", 600);
      if (v && v.Browser) activePorts.push({ port: p, browser: v.Browser });
    } catch (_) {}
  }
  console.log(JSON.stringify({ ok: true, statePath: STATE_PATH, state, activePorts, cookieFiles }, null, 2));
}

async function main() {
  const args = process.argv.slice(2);
  if (args[0] === "--init-state") {
    const geo = await maybeProbeEgressGeo();
    const state = persistState(buildState(geo));
    console.log(JSON.stringify({ ok: true, state }, null, 2));
    return;
  }
  if (args[0] === "--status") {
    await cmdStatus();
    return;
  }
  if (args[0] === "--check") {
    const port = Number(args[1] || 9222);
    await cmdCheck(port);
    return;
  }
  if (args[0] === "--sync-cookies") {
    const port = Number(args[1] || 9222);
    const out = await syncCookiesForPort(port, { force: true });
    console.log(JSON.stringify(out, null, 2));
    process.exit(out.ok ? 0 : 1);
  }

  // Long-running daemon loop
  let egressGeo = await maybeProbeEgressGeo();
  let state = persistState(buildState(egressGeo));
  let lastStateRefresh = Date.now();
  let running = true;
  process.on("SIGTERM", () => {
    running = false;
  });
  process.on("SIGINT", () => {
    running = false;
  });

  while (running) {
    try {
      const now = Date.now();
      if (now - lastStateRefresh >= 15000) {
        if (process.env.ROKBOT_EGRESS_TZ_SYNC === "1") {
          egressGeo = (await maybeProbeEgressGeo()) || egressGeo;
        }
        state = persistState(buildState(egressGeo));
        lastStateRefresh = now;
      }
      await runTick(state);
    } catch (err) {
      if (process.env.ROKBOT_STEALTH_VERBOSE === "1") {
        console.error("[stealth-daemon] tick error:", err.message);
      }
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
}

main().catch((err) => {
  console.error("[stealth-daemon] fatal:", err);
  process.exit(1);
});
