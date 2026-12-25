// Pure, Node 18-compatible anti-bot stealth & cookie persistence helpers.
// Zero external dependencies; safe to import directly from Vitest on the host.

const TIMEZONE_LOCALE_MAP = Object.freeze({
  "Asia/Shanghai": "zh-CN",
  "Asia/Chongqing": "zh-CN",
  "Asia/Harbin": "zh-CN",
  "Asia/Urumqi": "zh-CN",
  "Asia/Beijing": "zh-CN",
  "Asia/Hong_Kong": "zh-HK",
  "Asia/Macau": "zh-MO",
  "Asia/Taipei": "zh-TW",
  "Asia/Singapore": "en-SG",
  "Asia/Tokyo": "ja-JP",
  "Asia/Seoul": "ko-KR",
  "Asia/Bangkok": "th-TH",
  "Asia/Ho_Chi_Minh": "vi-VN",
  "Asia/Jakarta": "id-ID",
  "Asia/Kuala_Lumpur": "en-MY",
  "Asia/Manila": "en-PH",
  "Asia/Kolkata": "en-IN",
  "Asia/Calcutta": "en-IN",
  "Asia/Dubai": "en-AE",
  "Europe/London": "en-GB",
  "Europe/Dublin": "en-IE",
  "Europe/Berlin": "de-DE",
  "Europe/Zurich": "de-CH",
  "Europe/Vienna": "de-AT",
  "Europe/Paris": "fr-FR",
  "Europe/Amsterdam": "nl-NL",
  "Europe/Brussels": "fr-BE",
  "Europe/Madrid": "es-ES",
  "Europe/Rome": "it-IT",
  "Europe/Lisbon": "pt-PT",
  "Europe/Stockholm": "sv-SE",
  "Europe/Oslo": "nb-NO",
  "Europe/Copenhagen": "da-DK",
  "Europe/Helsinki": "fi-FI",
  "Europe/Warsaw": "pl-PL",
  "Europe/Prague": "cs-CZ",
  "Europe/Moscow": "ru-RU",
  "Australia/Sydney": "en-AU",
  "Australia/Melbourne": "en-AU",
  "Australia/Brisbane": "en-AU",
  "Pacific/Auckland": "en-NZ",
  "America/Toronto": "en-CA",
  "America/Vancouver": "en-CA",
  "America/Sao_Paulo": "pt-BR",
  "America/Mexico_City": "es-MX",
});

const COUNTRY_LOCALE_MAP = Object.freeze({
  CN: "zh-CN",
  TW: "zh-TW",
  HK: "zh-HK",
  MO: "zh-MO",
  JP: "ja-JP",
  KR: "ko-KR",
  SG: "en-SG",
  GB: "en-GB",
  IE: "en-IE",
  AU: "en-AU",
  NZ: "en-NZ",
  CA: "en-CA",
  US: "en-US",
  DE: "de-DE",
  AT: "de-AT",
  CH: "de-CH",
  FR: "fr-FR",
  ES: "es-ES",
  IT: "it-IT",
  PT: "pt-PT",
  BR: "pt-BR",
  NL: "nl-NL",
  SE: "sv-SE",
  NO: "nb-NO",
  DK: "da-DK",
  FI: "fi-FI",
  PL: "pl-PL",
  RU: "ru-RU",
  TH: "th-TH",
  VN: "vi-VN",
  ID: "id-ID",
  IN: "en-IN",
  MX: "es-MX",
});

const PERSONA_CORE_CHOICES = Object.freeze([4, 6, 8, 12]);
const LOCALE_TAG_RE = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;

/**
 * Parse a Chromium/Chrome version string like "Chromium 156.0.8078.159" or "156.0.8078.159".
 */
export function parseChromiumVersion(versionStr) {
  const raw = String(versionStr || "");
  const match = /(\d+)\.(\d+)\.(\d+)\.(\d+)/.exec(raw);
  if (match) {
    return {
      full: match[0],
      major: match[1],
    };
  }
  const majorOnly = /(?:Chrom(?:e|ium)\/|^\s*)(\d{2,3})\b/.exec(raw);
  if (majorOnly) {
    return {
      full: `${majorOnly[1]}.0.0.0`,
      major: majorOnly[1],
    };
  }
  return {
    full: "136.0.0.0",
    major: "136",
  };
}

function buildLanguageBundle(rawLocale) {
  const cleaned = String(rawLocale || "").trim().replace(/_/g, "-");
  const valid = LOCALE_TAG_RE.test(cleaned) ? cleaned : "en-US";
  const parts = valid.split("-");
  const primary = parts[0].toLowerCase();
  const region = parts[1] ? parts[1].toUpperCase() : "";
  const canonical = region ? `${primary}-${region}` : primary;

  const languages = [canonical];
  if (canonical.includes("-") && !languages.includes(primary)) {
    languages.push(primary);
  }
  if (!languages.includes("en-US") && primary !== "en") {
    languages.push("en-US");
  }
  if (!languages.includes("en")) {
    languages.push("en");
  }

  const acceptLanguage = languages
    .map((tag, idx) => {
      if (idx === 0) return tag;
      const q = Math.max(0.1, Number((1 - idx * 0.1).toFixed(1)));
      return `${tag};q=${q}`;
    })
    .join(",");

  return {
    locale: canonical,
    languages,
    acceptLanguage,
  };
}

/**
 * Derive coherent locale, navigator.languages, and Accept-Language header for an IANA timezone.
 */
export function deriveLocaleForTimezone(timeZone, overrideLang = "", countryCode = "") {
  const override = String(overrideLang || "").trim();
  if (override && LOCALE_TAG_RE.test(override.replace(/_/g, "-"))) {
    return buildLanguageBundle(override);
  }
  const tz = String(timeZone || "").trim();
  if (tz && Object.prototype.hasOwnProperty.call(TIMEZONE_LOCALE_MAP, tz)) {
    return buildLanguageBundle(TIMEZONE_LOCALE_MAP[tz]);
  }
  const cc = String(countryCode || "").trim().toUpperCase();
  if (cc && Object.prototype.hasOwnProperty.call(COUNTRY_LOCALE_MAP, cc)) {
    return buildLanguageBundle(COUNTRY_LOCALE_MAP[cc]);
  }
  if (tz.startsWith("America/")) return buildLanguageBundle("en-US");
  if (tz.startsWith("Europe/")) return buildLanguageBundle("en-GB");
  return buildLanguageBundle("en-US");
}

/**
 * Deterministic desktop-realistic hardwareConcurrency selection capped by real host cores.
 */
export function pickHardwareConcurrency(seedHex, hostCores = 4) {
  const maxCores = Math.max(2, Number.isFinite(Number(hostCores)) ? Math.floor(Number(hostCores)) : 4);
  const seed = String(seedHex || "").trim();
  const fitting = PERSONA_CORE_CHOICES.filter((n) => n <= maxCores);
  if (fitting.length === 0) {
    return maxCores;
  }
  if (/^[0-9a-f]{8,}/i.test(seed)) {
    const draw = Number.parseInt(seed.slice(0, 8), 16);
    if (Number.isFinite(draw)) {
      return fitting[draw % fitting.length];
    }
  }
  return fitting[fitting.length - 1];
}

/**
 * Build a coherent CDP Emulation.setUserAgentOverride payload matching the actual Chromium binary.
 */
export function buildCoherentUserAgentOverride({
  browserVersion,
  arch = "x64",
  locale = "en-US",
  acceptLanguage = "en-US,en;q=0.9",
  platformVersion = "6.1.0",
} = {}) {
  const parsed = parseChromiumVersion(browserVersion);
  const isArm = arch === "arm64" || arch === "aarch64" || arch === "arm";
  const navigatorPlatform = isArm ? "Linux aarch64" : "Linux x86_64";
  const uaArchToken = isArm ? "aarch64" : "x86_64";
  const chArch = isArm ? "arm" : "x86";
  const userAgent = `Mozilla/5.0 (X11; Linux ${uaArchToken}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${parsed.major}.0.0.0 Safari/537.36`;

  const brands = [
    { brand: "Chromium", version: parsed.major },
    { brand: "Not.A/Brand", version: "99" },
    { brand: "Google Chrome", version: parsed.major },
  ];
  const fullVersionList = [
    { brand: "Chromium", version: parsed.full },
    { brand: "Not.A/Brand", version: "99.0.0.0" },
    { brand: "Google Chrome", version: parsed.full },
  ];

  return {
    userAgent,
    acceptLanguage: acceptLanguage || buildLanguageBundle(locale).acceptLanguage,
    platform: navigatorPlatform,
    userAgentMetadata: {
      brands,
      fullVersionList,
      fullVersion: parsed.full,
      platform: "Linux",
      platformVersion: String(platformVersion || "6.1.0").split("-")[0] || "6.1.0",
      architecture: chArch,
      model: "",
      mobile: false,
      bitness: "64",
      wow64: false,
    },
  };
}

/**
 * Minimal, low-noise Page.addScriptToEvaluateOnNewDocument script.
 * Does NOT spoof fake WebGL GPU vendor strings so JS claims stay coherent with ANGLE/SwiftShader.
 */
export function buildStealthInitScript({
  languages = ["en-US", "en"],
  hardwareConcurrency = 4,
  platform = "Linux x86_64",
} = {}) {
  const langsJson = JSON.stringify(Array.isArray(languages) && languages.length ? languages : ["en-US", "en"]);
  const primaryLangJson = JSON.stringify((Array.isArray(languages) && languages[0]) || "en-US");
  const cores = Math.max(2, Number(hardwareConcurrency) || 4);
  const platformJson = JSON.stringify(platform || "Linux x86_64");

  return `(() => {
  try {
    const defineSafe = (obj, prop, getter) => {
      try {
        Object.defineProperty(obj, prop, { get: getter, configurable: true });
      } catch (_) {}
    };
    const proto = Navigator.prototype;
    defineSafe(proto, "webdriver", () => false);
    defineSafe(proto, "languages", () => Object.freeze(${langsJson}.slice()));
    defineSafe(proto, "language", () => ${primaryLangJson});
    defineSafe(proto, "platform", () => ${platformJson});
    defineSafe(proto, "hardwareConcurrency", () => ${cores});

    if (!window.chrome) {
      Object.defineProperty(window, "chrome", {
        value: { runtime: {}, app: { isInstalled: false } },
        configurable: true,
      });
    } else if (!window.chrome.runtime) {
      window.chrome.runtime = {};
    }

    if (navigator.plugins && navigator.plugins.length === 0) {
      const pdfPlugins = [
        { name: "PDF Viewer", filename: "internal-pdf-viewer", description: "Portable Document Format" },
        { name: "Chrome PDF Viewer", filename: "internal-pdf-viewer", description: "Portable Document Format" },
        { name: "Chromium PDF Viewer", filename: "internal-pdf-viewer", description: "Portable Document Format" },
      ];
      defineSafe(proto, "plugins", () => pdfPlugins);
      defineSafe(proto, "mimeTypes", () => [
        { type: "application/pdf", suffixes: "pdf", description: "Portable Document Format" },
        { type: "text/pdf", suffixes: "pdf", description: "Portable Document Format" },
      ]);
    }

    if (navigator.permissions && typeof navigator.permissions.query === "function") {
      const origQuery = navigator.permissions.query.bind(navigator.permissions);
      navigator.permissions.query = (params) => {
        if (params && params.name === "notifications") {
          return Promise.resolve({ state: Notification.permission === "denied" ? "prompt" : Notification.permission, onchange: null });
        }
        return origQuery(params);
      };
    }
  } catch (_) {}
})();`;
}

/**
 * Normalize a cookie identity key for deduplication/diffing.
 */
export function cookieKey(cookie) {
  const domain = String(cookie?.domain || "").toLowerCase();
  const path = String(cookie?.path || "/");
  const name = String(cookie?.name || "");
  return `${domain}\t${path}\t${name}`;
}

function isCookieValid(cookie, nowSec) {
  if (!cookie || typeof cookie.name !== "string" || !cookie.name) return false;
  if (typeof cookie.domain !== "string" || !cookie.domain) return false;
  if (typeof cookie.value !== "string") return false;
  const exp = Number(cookie.expires);
  if (Number.isFinite(exp) && exp > 0 && exp <= nowSec) return false;
  return true;
}

function sanitizeCookieForStorage(cookie) {
  const out = {
    name: String(cookie.name),
    value: String(cookie.value),
    domain: String(cookie.domain),
    path: String(cookie.path || "/"),
    secure: Boolean(cookie.secure),
    httpOnly: Boolean(cookie.httpOnly),
  };
  if (typeof cookie.sameSite === "string" && ["Strict", "Lax", "None"].includes(cookie.sameSite)) {
    out.sameSite = cookie.sameSite;
  }
  const exp = Number(cookie.expires);
  if (Number.isFinite(exp) && exp > 0) {
    out.expires = exp;
  }
  if (cookie.partitionKey && typeof cookie.partitionKey === "object") {
    out.partitionKey = cookie.partitionKey;
  }
  return out;
}

function cookieDigest(cookies) {
  const sorted = cookies
    .map((c) => `${cookieKey(c)}=${c.value}|${c.expires || 0}|${c.secure ? 1 : 0}|${c.httpOnly ? 1 : 0}`)
    .sort();
  return sorted.join("\n");
}

/**
 * Merge live cookies with persisted seed cookies while guarding against accidental wipes.
 * Returns { action: "save" | "restore" | "noop", cookies, reason }.
 */
export function mergeCookiesForPersist(existingSeedCookies, liveCookies, opts = {}) {
  const nowSec = Number.isFinite(opts.nowSec) ? opts.nowSec : Date.now() / 1000;
  const shrinkMinCookies = Number.isFinite(opts.shrinkMinCookies) ? opts.shrinkMinCookies : 10;

  const validSeed = (Array.isArray(existingSeedCookies) ? existingSeedCookies : [])
    .filter((c) => isCookieValid(c, nowSec))
    .map(sanitizeCookieForStorage);
  const validLive = (Array.isArray(liveCookies) ? liveCookies : [])
    .filter((c) => isCookieValid(c, nowSec))
    .map(sanitizeCookieForStorage);

  // Deduplicate keeping last occurrence
  const seedMap = new Map();
  for (const c of validSeed) seedMap.set(cookieKey(c), c);
  const liveMap = new Map();
  for (const c of validLive) liveMap.set(cookieKey(c), c);

  const seedArr = Array.from(seedMap.values());
  const liveArr = Array.from(liveMap.values());

  // Shrink-guard: never overwrite a populated seed with an empty or drastically shrunken jar.
  if (liveArr.length === 0 && seedArr.length > 0) {
    return {
      action: "restore",
      cookies: seedArr,
      reason: "live_jar_empty",
    };
  }
  if (
    seedArr.length >= shrinkMinCookies &&
    liveArr.length < Math.floor(seedArr.length * 0.25)
  ) {
    return {
      action: "restore",
      cookies: seedArr,
      reason: "live_jar_shrunk",
    };
  }

  // If live has everything in seed and nothing changed, skip write.
  if (cookieDigest(seedArr) === cookieDigest(liveArr)) {
    return {
      action: "noop",
      cookies: liveArr,
      reason: "unchanged",
    };
  }

  return {
    action: "save",
    cookies: liveArr,
    reason: seedArr.length === 0 ? "initial_capture" : "updated",
  };
}

/**
 * Filter persisted seed cookies down to valid unexpired entries missing from the live jar.
 */
export function filterRestorableCookies(seedCookies, liveCookies, opts = {}) {
  const nowSec = Number.isFinite(opts.nowSec) ? opts.nowSec : Date.now() / 1000;
  const liveKeys = new Set(
    (Array.isArray(liveCookies) ? liveCookies : [])
      .filter((c) => isCookieValid(c, nowSec))
      .map(cookieKey),
  );
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(seedCookies) ? seedCookies : []) {
    if (!isCookieValid(raw, nowSec)) continue;
    const sanitized = sanitizeCookieForStorage(raw);
    const key = cookieKey(sanitized);
    if (liveKeys.has(key) || seen.has(key)) continue;
    seen.add(key);
    out.push(sanitized);
  }
  return out;
}
