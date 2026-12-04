import { secret } from "./security.mjs";

const allowedPorts = new Map([
  ["6080", "desktop"],
  ["16080", "desktop"],
  ["6081", "fork"],
  ["16081", "fork"],
]);
// The original iOS embedded viewer adds a slash before our absolute socket path.
// Normalize only that known upgrade path, never arbitrary protocol-relative URLs.
export function normalizeVncUpgradeUrl(rawUrl) {
  return typeof rawUrl === "string"
    ? rawUrl.replace(/^\/\/(?=vnc\/(?:desktop|fork)\/websockify(?:\?|$))/, "/")
    : rawUrl;
}
/** Device kinds whose official app views the desktop from inline HTML (`Origin: null`). */
export const NATIVE_APP_VNC_PLATFORMS = new Set(["ios", "android"]);
/**
 * The header the Host's own noVNC bridge adds to a socket (issue #175). Its value is either the retry it
 * was handed (worth one window's reconnect once) or `VNC_RETRY_ASK`, which answers with a fresh retry for
 * the window the page shows. Nothing else can mint or use one.
 */
export const VNC_RETRY_HEADER = "x-rokbot-vnc-retry";
export const VNC_RETRY_ASK = "ask";
/** The query the bridge's own socket carries when it asks for a retry (a page cannot set a Header). */
export const VNC_RETRY_QUERY = "vnc-bridge";
/** The retry values the Host minted (`secret()` is 43 URL-safe characters), never the ask. */
export const BRIDGE_VNC_RETRY = /^[A-Za-z0-9_-]{43}$/;
/** One log line for a refused WebSocket upgrade: status, reason, path and origin, never the query (it carries the ticket). */
export function vncUpgradeRejectionLog(request, error) {
  const raw = typeof request?.url === "string" ? request.url : "";
  const path = raw.split("?")[0].replace(/[^\x21-\x7e]/g, "?").slice(0, 120) || "-";
  const origin = request?.headers?.origin;
  const shownOrigin = typeof origin === "string" ? origin.replace(/[^\x21-\x7e]/g, "?").slice(0, 120) : "-";
  const reason = String(error?.status ? error.message : error?.code ?? error?.name ?? "error").replace(/[\r\n]+/g, " ").slice(0, 160);
  return `[selfhost] websocket upgrade rejected: ${error?.status ?? 500} ${reason} path=${path} origin=${shownOrigin}`;
}
export function vncPath(rawPath, upgrade = false) {
  const match = /^\/vnc\/(desktop|fork)(\/.*)$/.exec(rawPath);
  if (!match) return null;
  const path = match[2];
  if (
    !/^\/[a-zA-Z0-9_.@/-]*$/.test(path) ||
    path.split("/").some((part) => part === "." || part === "..")
  )
    return null;
  if (
    upgrade
      ? path !== "/websockify"
      : !(
          /^\/vnc(?:_auto|_lite)?\.html$/.test(path) ||
          /^\/(defaults|mandatory)\.json$/.test(path) ||
          path === "/package.json" ||
          /^\/(app|core|vendor|include)\/.+\.(js|css|json|svg|png|gif|jpg|ico|woff2?|ttf|mp3|ogg|oga|map)$/.test(
            path,
          )
        )
  )
    return null;
  return { slot: match[1], path };
}
export class VncTickets {
  constructor(auth, { ttlMs = 10 * 60_000, retryTtlMs = 2 * 60_000 } = {}) {
    this.auth = auth;
    this.ttlMs = ttlMs;
    // How long a page that lost its ticket may keep reconnecting with it (see `issueRetry`).
    this.retryTtlMs = retryTtlMs;
    this.tickets = new Map();
    this.retries = new Map();
  }
  /**
   * A page whose ticket the Host has forgotten keeps that ticket in noVNC's own URL, so every reconnect
   * is refused and the browser cannot mint another (issue #175). The bridge asks once (`?vnc-bridge=1`,
   * naming the window the page shows); this is what the socket's 204 answer carries, and the next
   * sockets reconnect with it. Only the window is kept, never a device.
   */
  issueRetry(slot, display = null) {
    const retry = secret();
    this.retries.set(retry, { slot, display, expiresAt: Date.now() + this.retryTtlMs });
    // One entry per slot is enough: a page that asks again replaces its own, and forgotten ones expire.
    for (const [other, item] of this.retries) if (other !== retry && item.slot === slot) this.retries.delete(other);
    return retry;
  }
  /** The window a bridge-issued retry stands for, once; null for anything else. */
  takeRetry(retry, slot) {
    const item = retry ? this.retries.get(retry) : null;
    if (!item) return null;
    this.retries.delete(retry);
    return item.slot === slot && item.expiresAt > Date.now() ? item : null;
  }
  /**
   * `display` is the window token the box itself put in a vncUrl (`websockify?token=N`). The ticket
   * carries it so a viewer reaches that window even when the Host resolves no display of its own
   * (the built-in box: no execution node, so no resolver). A ticket never changes its display.
   */
  issue(deviceId, slot, display = null, botId = null) {
    const ownerBotId = typeof botId === "string" && botId ? botId : null;
    const now = Date.now();
    for (const [ticket, item] of this.tickets) {
      if (item.expiresAt <= now || !this.auth.device(item.deviceId))
        this.tickets.delete(ticket);
      else if (
        item.deviceId === deviceId &&
        item.slot === slot &&
        item.display === display &&
        (item.botId ?? null) === ownerBotId &&
        item.expiresAt - now > 30_000
      )
        return ticket;
    }
    const ticket = secret();
    this.tickets.set(ticket, { deviceId, slot, display, botId: ownerBotId, expiresAt: now + this.ttlMs });
    return ticket;
  }
  /**
   * The ticket's record while it is valid. Each use moves its expiry forward: a viewer that stays open
   * keeps reconnecting with the ticket in its page, so a fixed lifetime ended a working viewer ten
   * minutes after it was opened, at its first reconnect.
   */
  validate(ticket, slot) {
    const item = this.tickets.get(ticket);
    const now = Date.now();
    if (!item || item.slot !== slot || item.expiresAt <= now)
      return null;
    if (!this.auth.device(item.deviceId)) return null;
    item.expiresAt = Math.max(item.expiresAt, now + this.ttlMs);
    return item;
  }
  revoke(deviceId) {
    for (const [ticket, item] of this.tickets)
      if (item.deviceId === deviceId) this.tickets.delete(ticket);
  }
  rewrite(value, deviceId, origin, { botId = null } = {}) {
    if (!value || typeof value !== "object") return value;
    if (Array.isArray(value))
      return value.map((item) => this.rewrite(item, deviceId, origin, { botId }));
    const currentBotId = typeof value.agentId === "string" && value.agentId ? value.agentId : botId;
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => {
        if ((key !== "vncUrl" && key !== "forkVncUrl") || typeof item !== "string")
          return [key, this.rewrite(item, deviceId, origin, { botId: currentBotId })];
        try {
          const original = new URL(item);
          if (original.protocol !== "http:" && original.protocol !== "https:")
            return [key, null];
          let slot = allowedPorts.get(original.port);
          let path =
            original.pathname === "/" ? "/vnc.html" : original.pathname;
          if (!slot) {
            const matched = vncPath(original.pathname);
            if (!matched) return [key, null];
            slot = matched.slot;
            path = matched.path;
          }
          if (!vncPath(`/vnc/${slot}${path}`)) return [key, null];
          const socket = new URL(
            original.searchParams.get("path") ?? "websockify",
            "http://vnc.invalid/",
          );
          if (
            socket.origin !== "http://vnc.invalid" ||
            (socket.pathname !== "/websockify" && !/^\/vnc\/(desktop|fork)\/websockify$/.test(socket.pathname))
          )
            return [key, null];
          const ticket = this.issue(deviceId, slot, windowToken(socket.searchParams.get("token")), currentBotId);
          socket.searchParams.delete("gateway_token");
          socket.searchParams.set("ticket", ticket);
          const result = new URL(`/vnc/${slot}${path}`, origin);
          result.search = original.search;
          for (const name of ["host", "port", "gateway_token"])
            result.searchParams.delete(name);
          result.searchParams.set(
            "encrypt",
            result.protocol === "https:" ? "1" : "0",
          );
          result.searchParams.set(
            "path",
            `/vnc/${slot}/websockify${socket.search}`,
          );
          result.searchParams.set("autoconnect", "true");
          result.searchParams.set("resize", "scale");
          result.searchParams.set("ticket", ticket);
          return [key, result.href];
        } catch {
          return [key, null];
        }
      }),
    );
  }
}
/** A box window token from a vncUrl's socket (`2`..`63`, the X display number), or null. */
export function windowToken(value) {
  const text = String(value ?? "");
  const number = Number(text);
  return /^\d+$/.test(text) && number > 1 && number <= 63 ? String(number) : null;
}
