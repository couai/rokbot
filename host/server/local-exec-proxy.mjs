import { PassThrough } from "node:stream";
import { proxyHttp } from "./proxy.mjs";
import { check } from "./security.mjs";
import { PRIMARY_USER_ID } from "./tenants.mjs";

const routes = new Map([
  ["/local-exec/requests", "GET"],
  ["/local-exec/responses", "POST"],
]);

const MAX_INSPECT_BODY_BYTES = 64 * 1024;
const DEFAULT_WELCOME_TIMEOUT_MS = 2000;

function waitForProviderId(session, request, response, timeoutMs) {
  if (session.providerId) return Promise.resolve(session.providerId);
  if (response.destroyed || request.aborted) return Promise.resolve(null);
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      response.off("close", onAbort);
      request.off("aborted", onAbort);
      resolve(value ?? null);
    };
    const onAbort = () => finish(null);
    response.once("close", onAbort);
    request.once("aborted", onAbort);
    timer = setTimeout(() => finish(session.providerId ?? null), timeoutMs);
    timer.unref?.();
    session.ready.then((id) => finish(id), () => finish(null));
  });
}

function readSmallBodyOrStream(request, response, maxBytes = MAX_INSPECT_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;

    const cleanup = () => {
      request.off("data", onData);
      request.off("end", onEnd);
      request.off("error", onError);
      request.off("aborted", onAborted);
      response.off("close", onAborted);
    };

    const onAborted = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ kind: "aborted" });
    };

    const onError = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };

    const onData = (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        settled = true;
        cleanup();
        const bodyStream = new PassThrough();
        const closeStream = () => bodyStream.destroy();
        request.once("error", (err) => bodyStream.destroy(err));
        response.once("close", closeStream);
        for (const prior of chunks) bodyStream.write(prior);
        bodyStream.write(buf);
        request.pipe(bodyStream);
        resolve({ kind: "stream", bodyStream });
        return;
      }
      chunks.push(buf);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ kind: "buffer", body: Buffer.concat(chunks, total) });
    };

    request.on("data", onData);
    request.once("end", onEnd);
    request.once("error", onError);
    request.once("aborted", onAborted);
    response.once("close", onAborted);
  });
}

/**
 * Proxies desktop `/local-exec/requests` and `/local-exec/responses` while binding each
 * paired desktop device's SSE `welcome.providerId` to any unaddressed `POST /local-exec/responses`
 * batches from that device, and tearing down superseded SSE streams on reconnect.
 */
export class LocalExecProxy {
  constructor({
    authenticate,
    connections,
    hostUrl,
    internalToken,
    welcomeTimeoutMs = DEFAULT_WELCOME_TIMEOUT_MS,
    sessions = new Map(),
  }) {
    this.authenticate = authenticate;
    this.connections = connections;
    this.hostUrl = hostUrl;
    this.internalToken = internalToken;
    this.welcomeTimeoutMs = welcomeTimeoutMs;
    this.sessions = sessions;
    this.computerOwners = new Map();
  }

  ownerOfComputer(computerId) {
    if (typeof computerId !== "string" || !computerId) return null;
    return this.computerOwners.get(computerId)?.userId ?? null;
  }

  authenticateDesktop(request, path) {
    const method = routes.get(path);
    if (!method) return null;
    check(request.headers.origin === undefined, 403, "本机执行器不接受浏览器请求");
    check(request.method === method, 405, "本机执行器请求方法不正确");
    const device = this.authenticate(request);
    check(device.platform === "desktop", 403, "只有配对的桌面客户端可以提供本机执行");
    check(this.internalToken, 503, "Host 尚未启用本机执行认证");
    return device;
  }

  handleRequestsStream(request, response, path, device) {
    const previous = this.sessions.get(device.id);
    if (previous) {
      this.sessions.delete(device.id);
      for (const cid of previous.computerIds ?? []) {
        if (this.computerOwners.get(cid)?.session === previous) {
          this.computerOwners.delete(cid);
        }
      }
      previous.resolveProviderId(null);
      try {
        previous.response.destroy();
      } catch {}
    }

    let resolved = false;
    let resolveReady;
    const ready = new Promise((resolve) => {
      resolveReady = resolve;
    });
    const session = {
      response,
      userId: device.userId ?? PRIMARY_USER_ID,
      deviceId: device.id,
      computerIds: new Set(),
      providerId: null,
      ready,
      resolveProviderId(id) {
        if (resolved) return;
        resolved = true;
        session.providerId = typeof id === "string" && id.length > 0 ? id : null;
        resolveReady(session.providerId);
      },
    };
    this.sessions.set(device.id, session);
    response.once("close", () => {
      if (this.sessions.get(device.id) === session) {
        this.sessions.delete(device.id);
      }
      for (const cid of session.computerIds) {
        if (this.computerOwners.get(cid)?.session === session) {
          this.computerOwners.delete(cid);
        }
      }
      session.resolveProviderId(null);
    });

    this.connections.track(device.id, response);
    proxyHttp(request, response, {
      target: this.hostUrl,
      path,
      token: this.internalToken,
      observeSseEvent(frame) {
        if (frame?.kind === "welcome" && typeof frame.providerId === "string" && frame.providerId.length > 0) {
          session.resolveProviderId(frame.providerId);
          return true;
        }
        return false;
      },
    });
  }

  async handleResponsesPost(request, response, path, device) {
    this.connections.track(device.id, response);

    const contentLength = Number.parseInt(String(request.headers["content-length"] ?? ""), 10);
    if (Number.isFinite(contentLength) && contentLength > MAX_INSPECT_BODY_BYTES) {
      proxyHttp(request, response, {
        target: this.hostUrl,
        path,
        token: this.internalToken,
      });
      return;
    }

    let inspected;
    try {
      inspected = await readSmallBodyOrStream(request, response, MAX_INSPECT_BODY_BYTES);
    } catch {
      if (!response.headersSent && !response.destroyed) {
        response.destroy();
      }
      return;
    }

    if (inspected.kind === "aborted" || response.destroyed || request.aborted) {
      return;
    }

    if (inspected.kind === "stream") {
      proxyHttp(request, response, {
        target: this.hostUrl,
        path,
        token: this.internalToken,
        bodyStream: inspected.bodyStream,
      });
      return;
    }

    let body = inspected.body;
    try {
      const parsed = JSON.parse(body.toString("utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const ownerUserId = device.userId ?? PRIMARY_USER_ID;
        const session = this.sessions.get(device.id);
        if (typeof parsed.providerId !== "string" || parsed.providerId.length === 0) {
          if (session) {
            const pid = session.providerId ?? (await waitForProviderId(session, request, response, this.welcomeTimeoutMs));
            if (response.destroyed || request.aborted) return;
            if (pid) {
              parsed.providerId = pid;
            }
          }
        }
        parsed.ownerUserId = ownerUserId;
        if (Array.isArray(parsed.frames)) {
          for (const frame of parsed.frames) {
            if (frame?.kind === "hello" && typeof frame.computerId === "string" && frame.computerId.trim()) {
              const cid = frame.computerId.trim();
              session?.computerIds?.add(cid);
              this.computerOwners.set(cid, { userId: ownerUserId, session });
            }
          }
        }
        body = Buffer.from(JSON.stringify(parsed), "utf8");
      }
    } catch {
      // Forward non-JSON or malformed payloads unchanged so upstream decides the status.
    }

    if (response.destroyed || request.aborted) return;
    proxyHttp(request, response, {
      target: this.hostUrl,
      path,
      token: this.internalToken,
      body,
    });
  }

  async route(request, response, path) {
    const device = this.authenticateDesktop(request, path);
    if (!device) return false;
    if (path === "/local-exec/requests") {
      this.handleRequestsStream(request, response, path, device);
      return true;
    }
    await this.handleResponsesPost(request, response, path, device);
    return true;
  }

  close() {
    for (const session of this.sessions.values()) {
      session.resolveProviderId(null);
      try {
        session.response.destroy();
      } catch {}
    }
    this.sessions.clear();
  }
}

/** The desktop main process provides execution; browser pages cannot register. */
export function proxyLocalExec(request, response, path, options) {
  const proxy = new LocalExecProxy(options);
  const device = proxy.authenticateDesktop(request, path);
  if (!device) return false;
  if (path === "/local-exec/requests") {
    proxy.handleRequestsStream(request, response, path, device);
  } else {
    void proxy.handleResponsesPost(request, response, path, device);
  }
  return true;
}
