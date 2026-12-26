import path from 'node:path';
import type { BoxClientLike } from '../box/client.js';
import { assertSafeEndpointUrlSync } from '../util/ssrf.js';

export type BoxBrowserAction = 'navigate' | 'snapshot' | 'act' | 'eval' | 'tabs' | 'console';

const ALLOWED_NAV_PROTOCOLS = new Set(['http:', 'https:', 'about:']);
const ALLOWED_UPLOAD_ROOTS = ['/workspace/', '/home/box/'];

/** Validate a URL passed to `box_browser_navigate` / `box_browser_tabs` (rejects `file://`, `javascript:`, private/metadata IPs unless opted in). */
export function validateBrowserUrl(rawUrl: string, opts?: { allowLocalhost?: boolean }): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) throw new Error('url is required');
  if (trimmed === 'about:blank') return 'about:blank';
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid browser URL: ${trimmed}`);
  }
  if (!ALLOWED_NAV_PROTOCOLS.has(parsed.protocol.toLowerCase())) {
    throw new Error(`Blocked browser URL protocol: ${parsed.protocol} (only http/https/about:blank allowed)`);
  }
  if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
    assertSafeEndpointUrlSync(trimmed, Boolean(opts?.allowLocalhost));
  }
  return parsed.toString();
}

/** Validate file upload paths stay strictly inside `/workspace` or `/home/box` without traversal. */
export function validateUploadPaths(files: unknown): string[] {
  if (!Array.isArray(files) || files.length === 0) {
    throw new Error('files array is required for upload');
  }
  const out: string[] = [];
  for (const raw of files) {
    const s = String(raw ?? '').trim();
    if (!s || s.includes('\0')) throw new Error('Invalid upload file path');
    const norm = path.posix.normalize(s);
    if (!ALLOWED_UPLOAD_ROOTS.some((root) => norm.startsWith(root))) {
      throw new Error(`Blocked upload path outside /workspace or /home/box: ${s}`);
    }
    out.push(norm);
  }
  return out;
}

const PYTHON_CDP_DRIVER = String.raw`
import base64
import json
import os
import re
import socket
import struct
import subprocess
import sys
import time
import urllib.parse
import urllib.request

def _parse_display_num():
    raw = str(os.environ.get("DISPLAY") or ":1").strip()
    if raw.startswith(":"):
        raw = raw[1:]
    raw = raw.split(".", 1)[0]
    try:
        n = int(raw)
        return n if n >= 0 else 1
    except Exception:
        return 1

DISP_NUM = _parse_display_num()
CDP_PORT = int(os.environ.get("CHROMIUM_CDP_PORT") or (9221 + DISP_NUM))
CDP_HTTP = f"http://127.0.0.1:{CDP_PORT}"
_OWNER_SEG = re.sub(r"[^a-zA-Z0-9_-]", "_", str(os.environ.get("ROKBOT_BOX_USER_ID") or ""))[:48].strip("_")
PROFILE_DIR = (
    f"/home/box/.config/chromium-box/u_{_OWNER_SEG}-disp-{DISP_NUM}"
    if _OWNER_SEG
    else f"/home/box/.config/chromium-box/disp-{DISP_NUM}"
)
ACTIVE_TAB_FILE = f"/tmp/rokbot-browser-active-tab-{DISP_NUM}"
STEALTH_STATE_PATH = "/run/boxd/stealth-state.json"

def apply_stealth_state(ws):
    try:
        with open(STEALTH_STATE_PATH, "r", encoding="utf-8") as f:
            st = json.load(f)
    except Exception:
        return
    if not isinstance(st, dict) or st.get("enabled") is False:
        return
    ua = st.get("userAgentOverride")
    if isinstance(ua, dict) and ua.get("userAgent"):
        try:
            ws.call("Emulation.setUserAgentOverride", ua, timeout=4.0)
        except Exception:
            pass
    tz = st.get("timezone")
    if isinstance(tz, str) and tz:
        try:
            ws.call("Emulation.setTimezoneOverride", {"timezoneId": tz}, timeout=4.0)
        except Exception:
            pass
    loc = st.get("locale")
    if isinstance(loc, str) and loc:
        try:
            ws.call("Emulation.setLocaleOverride", {"locale": loc}, timeout=4.0)
        except Exception:
            pass
    hc = st.get("hardwareConcurrency")
    if isinstance(hc, int) and hc >= 2:
        try:
            ws.call("Emulation.setHardwareConcurrencyOverride", {"hardwareConcurrency": hc}, timeout=4.0)
        except Exception:
            pass

def http_json(path, method="GET", timeout=3.0):
    req = urllib.request.Request(CDP_HTTP + path, method=method)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        raw = resp.read().decode("utf-8", errors="replace")
        return json.loads(raw) if raw.strip() else {}

def cdp_ready():
    try:
        data = http_json("/json/list", timeout=1.5)
        return isinstance(data, list)
    except Exception:
        return False

def ensure_browser():
    if cdp_ready():
        return
    for fn in ("SingletonLock", "SingletonSocket", "SingletonCookie"):
        fp = os.path.join(PROFILE_DIR, fn)
        try:
            if os.path.lexists(fp):
                os.unlink(fp)
        except Exception:
            pass
    env = os.environ.copy()
    env.setdefault("DISPLAY", f":{DISP_NUM}")
    env["CHROMIUM_CDP_PORT"] = str(CDP_PORT)
    env["CHROMIUM_USER_DATA_DIR"] = PROFILE_DIR
    os.makedirs(PROFILE_DIR, exist_ok=True)
    log_f = open(f"/tmp/chromium-cdp-{DISP_NUM}.log", "ab")
    subprocess.Popen(
        ["/usr/local/bin/chromium-box", "about:blank"],
        env=env,
        stdout=log_f,
        stderr=log_f,
        stdin=subprocess.DEVNULL,
        start_new_session=True,
    )
    deadline = time.time() + 10.0
    while time.time() < deadline:
        if cdp_ready():
            return
        time.sleep(0.25)
    raise RuntimeError(f"Chromium CDP did not start on 127.0.0.1:{CDP_PORT} within 10s")

def read_active_tab_id():
    try:
        with open(ACTIVE_TAB_FILE, "r", encoding="utf-8") as f:
            return f.read().strip() or None
    except Exception:
        return None

def write_active_tab_id(tid):
    try:
        with open(ACTIVE_TAB_FILE, "w", encoding="utf-8") as f:
            f.write(str(tid or ""))
    except Exception:
        pass

def list_pages():
    targets = http_json("/json/list", timeout=3.0)
    return [t for t in targets if t.get("type") == "page" and t.get("webSocketDebuggerUrl")]

def get_page_target(target_id=None):
    pages = list_pages()
    if not pages:
        try:
            created = http_json("/json/new?about:blank", method="PUT", timeout=3.0)
        except Exception:
            created = http_json("/json/new?about:blank", method="GET", timeout=3.0)
        if created.get("webSocketDebuggerUrl"):
            write_active_tab_id(created.get("id"))
            return created
        pages = list_pages()
    if not pages:
        raise RuntimeError("No debuggable Chromium page target available")
    want = target_id or read_active_tab_id()
    if want:
        for p in pages:
            if p.get("id") == want:
                return p
    return pages[0]

def get_page_ws_url(target_id=None):
    return get_page_target(target_id)["webSocketDebuggerUrl"]

class MiniWS:
    def __init__(self, url, timeout=20.0):
        u = urllib.parse.urlparse(url)
        host = u.hostname or "127.0.0.1"
        port = u.port or 9222
        path = (u.path or "/") + (("?" + u.query) if u.query else "")
        self.sock = socket.create_connection((host, port), timeout=timeout)
        self.sock.settimeout(timeout)
        key = base64.b64encode(os.urandom(16)).decode("ascii")
        req = (
            f"GET {path} HTTP/1.1\r\n"
            f"Host: {host}:{port}\r\n"
            f"Upgrade: websocket\r\n"
            f"Connection: Upgrade\r\n"
            f"Sec-WebSocket-Key: {key}\r\n"
            f"Sec-WebSocket-Version: 13\r\n\r\n"
        )
        self.sock.sendall(req.encode("ascii"))
        buf = b""
        while b"\r\n\r\n" not in buf:
            chunk = self.sock.recv(4096)
            if not chunk:
                raise RuntimeError("WebSocket handshake closed unexpectedly")
            buf += chunk
        header, rest = buf.split(b"\r\n\r\n", 1)
        if b"101" not in header.split(b"\r\n", 1)[0]:
            raise RuntimeError("WebSocket handshake rejected: " + header.decode("latin1", errors="replace")[:200])
        self._buf = bytearray(rest)
        self._next_id = 1
        self.events = []

    def _read_exact(self, n):
        while len(self._buf) < n:
            chunk = self.sock.recv(max(4096, n - len(self._buf)))
            if not chunk:
                raise RuntimeError("WebSocket EOF")
            self._buf.extend(chunk)
        out = bytes(self._buf[:n])
        del self._buf[:n]
        return out

    def _send_frame(self, payload, opcode=1):
        data = payload.encode("utf-8") if isinstance(payload, str) else payload
        mask = os.urandom(4)
        length = len(data)
        header = bytearray([0x80 | opcode])
        if length < 126:
            header.append(0x80 | length)
        elif length < 65536:
            header.append(0x80 | 126)
            header.extend(struct.pack("!H", length))
        else:
            header.append(0x80 | 127)
            header.extend(struct.pack("!Q", length))
        header.extend(mask)
        masked = bytes(b ^ mask[i & 3] for i, b in enumerate(data))
        self.sock.sendall(bytes(header) + masked)

    def _recv_message(self):
        chunks = []
        while True:
            b1, b2 = self._read_exact(2)
            fin = (b1 & 0x80) != 0
            opcode = b1 & 0x0F
            masked = (b2 & 0x80) != 0
            length = b2 & 0x7F
            if length == 126:
                length = struct.unpack("!H", self._read_exact(2))[0]
            elif length == 127:
                length = struct.unpack("!Q", self._read_exact(8))[0]
            mask = self._read_exact(4) if masked else None
            payload = self._read_exact(length)
            if mask is not None:
                payload = bytes(b ^ mask[i & 3] for i, b in enumerate(payload))
            if opcode == 9:
                self._send_frame(payload, opcode=10)
                continue
            if opcode == 10:
                continue
            if opcode == 8:
                raise RuntimeError("WebSocket closed by browser")
            chunks.append(payload)
            if fin:
                return b"".join(chunks).decode("utf-8", errors="replace")

    def call(self, method, params=None, timeout=20.0):
        self.sock.settimeout(timeout)
        cid = self._next_id
        self._next_id += 1
        msg = {"id": cid, "method": method}
        if params is not None:
            msg["params"] = params
        self._send_frame(json.dumps(msg))
        deadline = time.time() + timeout
        while time.time() < deadline:
            raw = self._recv_message()
            obj = json.loads(raw)
            if obj.get("id") == cid:
                if "error" in obj:
                    raise RuntimeError(f"CDP {method} error: {obj['error']}")
                return obj.get("result") or {}
            if "method" in obj:
                self.events.append(obj)
        raise RuntimeError(f"CDP {method} timed out")

    def drain_events(self, duration_sec=0.8):
        deadline = time.time() + max(0.05, min(duration_sec, 10.0))
        while time.time() < deadline:
            rem = deadline - time.time()
            if rem <= 0:
                break
            self.sock.settimeout(min(rem, 0.25))
            try:
                raw = self._recv_message()
                obj = json.loads(raw)
                if "method" in obj:
                    self.events.append(obj)
            except (socket.timeout, TimeoutError):
                continue
            except Exception:
                break

    def eval_js(self, expression, timeout=15.0):
        res = self.call(
            "Runtime.evaluate",
            {"expression": expression, "awaitPromise": True, "returnByValue": True},
            timeout=timeout,
        )
        if res.get("exceptionDetails"):
            ex = res["exceptionDetails"]
            desc = (ex.get("exception") or {}).get("description") or ex.get("text") or "JS exception"
            raise RuntimeError(desc)
        return (res.get("result") or {}).get("value")

    def close(self):
        try:
            self.sock.close()
        except Exception:
            pass

def wait_for_load(ws, wait_ms=600):
    deadline = time.time() + 12.0
    while time.time() < deadline:
        try:
            st = ws.eval_js("document.readyState", timeout=5.0)
            if st in ("complete", "interactive"):
                break
        except Exception:
            pass
        time.sleep(0.2)
    if wait_ms > 0:
        time.sleep(min(wait_ms, 5000) / 1000.0)

SNAPSHOT_JS = """((maxText, maxEls) => {
  const isVis = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    const cs = getComputedStyle(el);
    return cs.visibility !== 'hidden' && cs.display !== 'none';
  };
  const candidates = Array.from(document.querySelectorAll('a,button,input,textarea,select,[role="button"],[role="link"],[contenteditable="true"]'));
  const elements = [];
  let idx = 1;
  for (const el of candidates) {
    if (!isVis(el)) continue;
    const ref = 'e' + idx++;
    el.setAttribute('data-rok-ref', ref);
    const tag = el.tagName.toLowerCase();
    const role = el.getAttribute('role') || '';
    const txt = (el.innerText || el.getAttribute('aria-label') || el.getAttribute('title') || '').replace(/\\s+/g, ' ').trim().slice(0, 120);
    const rec = { ref, tag };
    if (role) rec.role = role;
    if (txt) rec.text = txt;
    if (tag === 'a' && el.href) rec.href = String(el.href).slice(0, 240);
    if (el.getAttribute('placeholder')) rec.placeholder = el.getAttribute('placeholder').slice(0, 80);
    if (tag === 'input' || tag === 'textarea' || tag === 'select') {
      if (el.type) rec.type = el.type;
      if (typeof el.value === 'string' && el.value) rec.value = el.value.slice(0, 80);
    }
    elements.push(rec);
    if (elements.length >= maxEls) break;
  }
  const bodyText = (document.body ? (document.body.innerText || '') : '').replace(/\\n{3,}/g, '\\n\\n').trim().slice(0, maxText);
  return {
    url: location.href,
    title: document.title || '',
    text: bodyText,
    interactiveCount: elements.length,
    elements,
  };
})"""

def main():
    payload = json.loads(base64.b64decode(sys.argv[1]).decode("utf-8"))
    op = payload.get("op")
    args = payload.get("args") or {}

    ensure_browser()

    if op == "tabs":
        action = (args.get("action") or "list").lower()
        if action == "list":
            pages = list_pages()
            active_id = read_active_tab_id() or (pages[0]["id"] if pages else None)
            print(json.dumps({
                "ok": True,
                "activeTargetId": active_id,
                "tabs": [
                    {
                        "targetId": p.get("id"),
                        "title": p.get("title", ""),
                        "url": p.get("url", ""),
                        "active": p.get("id") == active_id,
                    }
                    for p in pages
                ],
            }, ensure_ascii=False))
            return
        if action == "new":
            url = args.get("url") or "about:blank"
            q = urllib.parse.quote(url, safe="")
            try:
                created = http_json(f"/json/new?{q}", method="PUT", timeout=5.0)
            except Exception:
                created = http_json(f"/json/new?{q}", method="GET", timeout=5.0)
            tid = created.get("id")
            write_active_tab_id(tid)
            print(json.dumps({
                "ok": True,
                "action": "new",
                "targetId": tid,
                "url": created.get("url", url),
                "title": created.get("title", ""),
            }, ensure_ascii=False))
            return
        if action == "switch":
            tid = str(args.get("targetId") or "").strip()
            pages = list_pages()
            match = next((p for p in pages if p.get("id") == tid), None)
            if not match:
                raise RuntimeError(f"Tab not found: {tid}")
            write_active_tab_id(tid)
            try:
                http_json(f"/json/activate/{tid}", method="GET", timeout=3.0)
            except Exception:
                pass
            print(json.dumps({
                "ok": True,
                "action": "switch",
                "targetId": tid,
                "url": match.get("url", ""),
                "title": match.get("title", ""),
            }, ensure_ascii=False))
            return
        if action == "close":
            tid = str(args.get("targetId") or read_active_tab_id() or "").strip()
            if not tid:
                raise RuntimeError("targetId is required to close tab")
            try:
                req = urllib.request.Request(f"{CDP_HTTP}/json/close/{tid}", method="GET")
                with urllib.request.urlopen(req, timeout=3.0) as resp:
                    resp.read()
            except Exception as exc:
                raise RuntimeError(f"Failed to close tab {tid}: {exc}")
            pages = list_pages()
            if read_active_tab_id() == tid:
                write_active_tab_id(pages[0]["id"] if pages else "")
            print(json.dumps({
                "ok": True,
                "action": "close",
                "closedTargetId": tid,
                "remainingTabs": len(pages),
            }, ensure_ascii=False))
            return
        raise RuntimeError(f"Unsupported tabs action: {action}")

    ws_url = get_page_ws_url(args.get("targetId"))
    ws = MiniWS(ws_url, timeout=25.0)
    try:
        ws.call("Page.enable")

        if op == "console":
            ws.call("Runtime.enable")
            ws.call("Log.enable")
            ws.call("Network.enable")
            if args.get("reload"):
                ws.call("Page.reload")
            wait_ms = max(100, min(8000, int(args.get("durationMs") or 800)))
            ws.drain_events(wait_ms / 1000.0)
            console_logs = []
            exceptions = []
            network_errors = []
            for ev in ws.events:
                m = ev.get("method")
                p = ev.get("params") or {}
                if m == "Runtime.consoleAPICalled":
                    args_list = [str(a.get("value") if "value" in a else (a.get("description") or a.get("type"))) for a in (p.get("args") or [])]
                    console_logs.append({"type": p.get("type", "log"), "text": " ".join(args_list)[:400]})
                elif m == "Runtime.exceptionThrown":
                    ex = p.get("exceptionDetails") or {}
                    exceptions.append({
                        "text": ex.get("text", ""),
                        "description": ((ex.get("exception") or {}).get("description") or "")[:500],
                    })
                elif m == "Log.entryAdded":
                    entry = p.get("entry") or {}
                    if entry.get("level") in ("error", "warning"):
                        console_logs.append({"type": entry.get("level"), "text": str(entry.get("text", ""))[:400], "source": entry.get("source")})
                elif m == "Network.loadingFailed":
                    network_errors.append({"kind": "failed", "errorText": p.get("errorText", ""), "type": p.get("type", "")})
                elif m == "Network.responseReceived":
                    resp = p.get("response") or {}
                    status = int(resp.get("status") or 0)
                    if status >= 400:
                        network_errors.append({"kind": "http", "status": status, "url": str(resp.get("url", ""))[:240]})
            print(json.dumps({
                "ok": True,
                "consoleLogs": console_logs[-50:],
                "exceptions": exceptions[-25:],
                "networkErrors": network_errors[-40:],
            }, ensure_ascii=False))
            return

        if op == "navigate":
            apply_stealth_state(ws)
            nav_action = (args.get("action") or "goto").lower()
            wait_ms = int(args.get("waitMs") or 600)
            if nav_action == "goto":
                url = args.get("url") or "about:blank"
                ws.call("Page.navigate", {"url": url})
            elif nav_action == "reload":
                ws.call("Page.reload")
            elif nav_action in ("back", "forward"):
                hist = ws.call("Page.getNavigationHistory")
                entries = hist.get("entries") or []
                cur_idx = int(hist.get("currentIndex") or 0)
                target_idx = cur_idx - 1 if nav_action == "back" else cur_idx + 1
                if 0 <= target_idx < len(entries):
                    ws.call("Page.navigateToHistoryEntry", {"entryId": entries[target_idx]["id"]})
            wait_for_load(ws, wait_ms)
            snap = ws.eval_js(f"{SNAPSHOT_JS}(1200, 30)")
            print(json.dumps({
                "ok": True,
                "url": snap.get("url", ""),
                "title": snap.get("title", ""),
                "textPreview": snap.get("text", ""),
                "interactiveCount": snap.get("interactiveCount", 0),
            }, ensure_ascii=False))
            return

        if op == "snapshot":
            max_text = max(200, min(16000, int(args.get("maxTextChars") or 6000)))
            max_els = max(1, min(120, int(args.get("maxElements") or 60)))
            snap = ws.eval_js(f"{SNAPSHOT_JS}({max_text}, {max_els})")
            print(json.dumps({"ok": True, **snap}, ensure_ascii=False))
            return

        if op == "act":
            act = (args.get("action") or "click").lower()
            ref = args.get("ref") or ""
            selector = args.get("selector") or (f'[data-rok-ref="{ref}"]' if ref else "")
            if act == "wait":
                wait_ms = max(50, min(10000, int(args.get("waitMs") or 500)))
                time.sleep(wait_ms / 1000.0)
                info = ws.eval_js("({url: location.href, title: document.title || ''})")
                print(json.dumps({"ok": True, "action": act, "detail": f"waited {wait_ms}ms", **info}, ensure_ascii=False))
                return
            if act == "scroll":
                dy = int(args.get("deltaY") or 600)
                ws.eval_js(f"window.scrollBy(0, {dy})")
                time.sleep(0.25)
                info = ws.eval_js("({url: location.href, title: document.title || ''})")
                print(json.dumps({"ok": True, "action": act, "detail": f"scrolled {dy}px", **info}, ensure_ascii=False))
                return
            if act == "press":
                key = str(args.get("key") or "Enter")
                ws.call("Input.dispatchKeyEvent", {"type": "keyDown", "key": key, "text": "\r" if key == "Enter" else ""})
                ws.call("Input.dispatchKeyEvent", {"type": "keyUp", "key": key})
                time.sleep(0.3)
                info = ws.eval_js("({url: location.href, title: document.title || ''})")
                print(json.dumps({"ok": True, "action": act, "detail": f"pressed {key}", **info}, ensure_ascii=False))
                return
            if act == "screenshot":
                params = {"format": "png"}
                if selector:
                    ws.call("DOM.enable")
                    doc = ws.call("DOM.getDocument", {"depth": 1})
                    root_id = (doc.get("root") or {}).get("nodeId")
                    node = ws.call("DOM.querySelector", {"nodeId": root_id, "selector": selector})
                    nid = node.get("nodeId") or 0
                    if nid <= 0:
                        raise RuntimeError(f"Element not found for screenshot: {selector}")
                    bm = ws.call("DOM.getBoxModel", {"nodeId": nid})
                    quad = (bm.get("model") or {}).get("border") or []
                    if len(quad) == 8:
                        xs = quad[0::2]
                        ys = quad[1::2]
                        x, y = max(0, min(xs)), max(0, min(ys))
                        w, h = max(1, max(xs) - x), max(1, max(ys) - y)
                        params["clip"] = {"x": x, "y": y, "width": w, "height": h, "scale": 1}
                shot = ws.call("Page.captureScreenshot", params, timeout=20.0)
                png_bytes = base64.b64decode(shot["data"])
                save_path = args.get("savePath") or f"/workspace/browser-shot-{int(time.time()*1000)}.png"
                if not (save_path.startswith("/workspace/") or save_path.startswith("/home/box/")):
                    save_path = f"/workspace/browser-shot-{int(time.time()*1000)}.png"
                os.makedirs(os.path.dirname(save_path), exist_ok=True)
                with open(save_path, "wb") as f:
                    f.write(png_bytes)
                print(json.dumps({"ok": True, "action": "screenshot", "path": save_path, "byteLength": len(png_bytes)}, ensure_ascii=False))
                return
            if not selector:
                raise RuntimeError(f"action '{act}' requires ref or selector")
            sel_js = json.dumps(selector)
            if act == "upload":
                files = args.get("files") or []
                ws.call("DOM.enable")
                doc = ws.call("DOM.getDocument", {"depth": 1})
                root_id = (doc.get("root") or {}).get("nodeId")
                node = ws.call("DOM.querySelector", {"nodeId": root_id, "selector": selector})
                nid = node.get("nodeId") or 0
                if nid <= 0:
                    raise RuntimeError(f"File input element not found for {selector}")
                ws.call("DOM.setFileInputFiles", {"nodeId": nid, "files": files})
                print(json.dumps({"ok": True, "action": "upload", "files": files, "selector": selector}, ensure_ascii=False))
                return
            if act == "click":
                res = ws.eval_js(f"""(() => {{
                  const el = document.querySelector({sel_js});
                  if (!el) return {{ found: false }};
                  el.scrollIntoView({{ block: 'center', inline: 'center', behavior: 'instant' }});
                  const r = el.getBoundingClientRect();
                  const cx = Math.round(r.left + r.width / 2);
                  const cy = Math.round(r.top + r.height / 2);
                  const visible = r.width > 0 && r.height > 0 && cx >= 0 && cy >= 0 && cx <= window.innerWidth && cy <= window.innerHeight;
                  return {{
                    found: true,
                    visible,
                    cx,
                    cy,
                    tag: el.tagName.toLowerCase(),
                    text: (el.innerText || '').trim().slice(0, 80)
                  }};
                }})()""")
                if not res.get("found"):
                    raise RuntimeError(f"Element not found for {selector}")
                used_trusted = False
                if res.get("visible"):
                    cx, cy = res.get("cx"), res.get("cy")
                    try:
                        ws.call("Input.dispatchMouseEvent", {"type": "mouseMoved", "x": cx, "y": cy})
                        ws.call("Input.dispatchMouseEvent", {"type": "mousePressed", "x": cx, "y": cy, "button": "left", "clickCount": 1})
                        ws.call("Input.dispatchMouseEvent", {"type": "mouseReleased", "x": cx, "y": cy, "button": "left", "clickCount": 1})
                        used_trusted = True
                    except Exception:
                        used_trusted = False
                if not used_trusted:
                    ws.eval_js(f"document.querySelector({sel_js})?.click()")
                time.sleep(min(int(args.get("waitMs") or 400), 5000) / 1000.0)
                info = ws.eval_js("({url: location.href, title: document.title || ''})")
                print(json.dumps({"ok": True, "action": act, "trusted": used_trusted, "detail": f"clicked {res.get('tag')} {res.get('text', '')}".strip(), **info}, ensure_ascii=False))
                return
            if act == "type":
                raw_text = str(args.get("text") or "")
                text_js = json.dumps(raw_text)
                clear_val = bool(args.get("clear", True))
                clear_js = "true" if clear_val else "false"
                res = ws.eval_js(f"""(() => {{
                  const el = document.querySelector({sel_js});
                  if (!el) return {{ found: false }};
                  el.scrollIntoView({{ block: 'center', behavior: 'instant' }});
                  el.focus();
                  if ({clear_js}) {{
                    if (el.isContentEditable) {{
                      const sel = window.getSelection();
                      if (sel) {{
                        sel.selectAllChildren(el);
                        sel.deleteFromDocument();
                      }}
                    }} else if (typeof el.select === 'function') {{
                      el.select();
                    }} else if ('value' in el) {{
                      el.value = '';
                    }}
                  }}
                  return {{ found: true, tag: el.tagName.toLowerCase(), isContentEditable: Boolean(el.isContentEditable) }};
                }})()""")
                if not res.get("found"):
                    raise RuntimeError(f"Element not found for {selector}")
                used_trusted = False
                try:
                    if clear_val:
                        ws.call("Input.dispatchKeyEvent", {"type": "keyDown", "key": "Backspace", "code": "Backspace", "windowsVirtualKeyCode": 8})
                        ws.call("Input.dispatchKeyEvent", {"type": "keyUp", "key": "Backspace", "code": "Backspace", "windowsVirtualKeyCode": 8})
                    if raw_text:
                        ws.call("Input.insertText", {"text": raw_text})
                    used_trusted = True
                except Exception:
                    used_trusted = False
                if not used_trusted:
                    ws.eval_js(f"""(() => {{
                      const el = document.querySelector({sel_js});
                      if (!el) return;
                      if (el.isContentEditable) {{
                        if ({clear_js}) el.innerText = '';
                        el.innerText += {text_js};
                      }} else {{
                        if ({clear_js}) el.value = '';
                        el.value += {text_js};
                      }}
                      el.dispatchEvent(new Event('input', {{ bubbles: true }}));
                      el.dispatchEvent(new Event('change', {{ bubbles: true }}));
                    }})()""")
                info = ws.eval_js("({url: location.href, title: document.title || ''})")
                print(json.dumps({"ok": True, "action": act, "trusted": used_trusted, "detail": f"typed into {res.get('tag')}", **info}, ensure_ascii=False))
                return
            if act == "select":
                val_js = json.dumps(str(args.get("value") if args.get("value") is not None else args.get("text") or ""))
                res = ws.eval_js(f"""(() => {{
                  const el = document.querySelector({sel_js});
                  if (!el) return {{ found: false }};
                  el.value = {val_js};
                  el.dispatchEvent(new Event('input', {{ bubbles: true }}));
                  el.dispatchEvent(new Event('change', {{ bubbles: true }}));
                  return {{ found: true, value: el.value }};
                }})()""")
                if not res.get("found"):
                    raise RuntimeError(f"Element not found for {selector}")
                info = ws.eval_js("({url: location.href, title: document.title || ''})")
                print(json.dumps({"ok": True, "action": act, "detail": f"selected {res.get('value')}", **info}, ensure_ascii=False))
                return
            raise RuntimeError(f"Unsupported browser action: {act}")

        if op == "eval":
            expr = str(args.get("expression") or "").strip()
            if not expr:
                raise RuntimeError("expression is required")
            val = ws.eval_js(expr, timeout=15.0)
            out_json = json.dumps({"ok": True, "value": val}, ensure_ascii=False)
            if len(out_json) > 16384:
                print(json.dumps({"ok": True, "value": json.dumps(val, ensure_ascii=False)[:15000], "truncated": True}, ensure_ascii=False))
            else:
                print(out_json)
            return

        raise RuntimeError(f"Unknown browser op: {op}")
    finally:
        ws.close()

if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False))
        sys.exit(1)
`;

export async function runBoxBrowserAction(
  boxClient: BoxClientLike,
  op: BoxBrowserAction,
  args: Record<string, unknown>,
  opts?: { ownerUserId?: string },
): Promise<{ output: unknown; isError?: boolean }> {
  const sanitizedArgs: Record<string, unknown> = { ...args };
  if (op === 'navigate') {
    const navAction = String(args.action ?? 'goto').toLowerCase();
    if (navAction === 'goto') {
      sanitizedArgs.url = validateBrowserUrl(String(args.url ?? ''));
    }
  } else if (op === 'tabs') {
    const action = String(args.action ?? 'list').toLowerCase();
    if (action === 'new' && typeof args.url === 'string' && args.url.trim()) {
      sanitizedArgs.url = validateBrowserUrl(args.url);
    }
  } else if (op === 'act' && String(args.action ?? '').toLowerCase() === 'upload') {
    sanitizedArgs.files = validateUploadPaths(args.files);
  }
  const encodedPayload = Buffer.from(JSON.stringify({ op, args: sanitizedArgs }), 'utf8').toString('base64');
  const encodedScript = Buffer.from(PYTHON_CDP_DRIVER, 'utf8').toString('base64');
  const safeOwner = opts?.ownerUserId
    ? opts.ownerUserId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48).replace(/^_+|_+$/g, '')
    : '';
  const ownerPrefix = safeOwner ? `ROKBOT_BOX_USER_ID="${safeOwner}" ` : '';
  const cmd = `${ownerPrefix}python3 -c "import base64,sys; exec(base64.b64decode('${encodedScript}').decode('utf-8'))" "${encodedPayload}"`;

  const res = await boxClient.exec({ cmd, timeoutMs: 30_000, maxOutputBytes: 128 * 1024 });
  const rawOut = (res.stdout || '').trim();
  const lastLine = rawOut.split('\n').filter(Boolean).pop() ?? '';
  if (lastLine) {
    try {
      const parsed = JSON.parse(lastLine) as Record<string, unknown>;
      return { output: parsed, isError: parsed.ok === false || res.exitCode !== 0 };
    } catch {
      // fall through
    }
  }
  return {
    output: {
      ok: false,
      error: (res.stderr || res.stdout || `box browser exited with code ${res.exitCode}`).slice(0, 800),
    },
    isError: true,
  };
}
