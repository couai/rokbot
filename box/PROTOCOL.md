# boxd protocol — `rokbot-box/v1`

Cleanroom contract between the RokBot Host (client) and `boxd`, the daemon that
runs inside a Bot computer ("Box"). Designed from scratch for RokBot Native
(Track B). There is no legacy wire-compatibility requirement.

Clients (phones, web, desktop) never talk to boxd directly. Only the Host does.
End users see the desktop through the Host's `/vnc/*` proxy, which points at
the noVNC slot described in §6.

---

## 1. Conventions

| Item | Rule |
|---|---|
| Transport | HTTP/1.1, JSON bodies (`Content-Type: application/json`) unless stated. |
| Auth | Every route except unauthenticated `GET /health` requires `Authorization: Bearer <token>`. The token is configured at boxd start (`BOXD_TOKEN` or `BOXD_TOKEN_FILE`), must be 32–256 printable ASCII chars, and is compared in constant time. Missing/wrong token → `401`. |
| Binary data | Base64 (standard alphabet, padded) in JSON fields named `data`. Screenshots are raw image bytes. |
| Times | Milliseconds (`…Ms`) as integers. |
| Paths | Absolute POSIX paths. Every path goes through the **path guard** (§3.1). |
| Errors | Non-2xx responses carry `{"error":{"code":"<code>","message":"<human text>"}}`. |
| Unknown fields | Ignored by both sides (forward compatible). |
| Versioning | `protocol` in `/health` is `rokbot-box/v1`. Breaking changes bump it. Routes are under `/v1/`. |

Error codes:

| HTTP | code | Meaning |
|---|---|---|
| 400 | `bad_request` | Malformed JSON, missing/invalid field. |
| 401 | `unauthorized` | Missing or wrong bearer token. |
| 403 | `path_forbidden` | Path outside allowed roots or on the deny list. |
| 404 | `not_found` | File, exec id, fork or window does not exist. |
| 405 | `method_not_allowed` | Wrong HTTP method. |
| 409 | `checksum_mismatch` | sha256 verification failed (write, finalize). |
| 409 | `conflict` | e.g. exec id already in use, fork limit reached. |
| 413 | `too_large` | Body or chunk exceeds limits. |
| 501 | `unsupported` | Feature not available (e.g. no GUI backend). |
| 503 | `unavailable` | Backend temporarily unavailable (display not up). |
| 500 | `internal` | Anything else. |

---

## 2. Ports

| Port | Service | Notes |
|---|---|---|
| `1337` | **exec** service: health, exec, files, forks | Default `BOXD_EXEC_ADDR=0.0.0.0:1337`. |
| `1339` | **window** service: screenshot, input, windows | Default `BOXD_WINDOW_ADDR=0.0.0.0:1339`. Bound to the main display `:1`. |
| `14000+N` | **fork N** (N = 1…`BOXD_FORK_MAX`, default 8) | One port serving the union of the exec and window routes for that fork. |
| `6080` | noVNC for main desktop (display `:1`), no token | websockify + noVNC static files. |
| `6081` | noVNC token slot | `?path=websockify%3Ftoken%3D<D>` selects display `:D` (main = `1`, fork N = `10+N`). |
| `5900+D` | raw VNC for display `:D` | Bound to `127.0.0.1` only; reached through websockify. |

The Host should expose only what it proxies; 1337/1339/14000+ are meant for the
Host's private network.

---

## 3. Exec service (port 1337, and every fork port)

### `GET /health`
Without a valid token:
```json
{"protocol":"rokbot-box/v1","ready":true}
```
With a valid token:
```json
{
  "protocol": "rokbot-box/v1",
  "ready": true,
  "version": "0.1.0",
  "os": "linux", "arch": "arm64",
  "hostname": "box",
  "startedAtMs": 1765600000000,
  "fork": null,
  "services": {
    "exec":   {"port": 1337},
    "window": {"port": 1339, "available": true, "backend": "x11", "display": ":1"},
    "vnc":    {"port": 6081, "desktopPort": 6080, "display": ":1", "token": "1"},
    "forks":  {"basePort": 14000, "max": 8, "active": 0}
  },
  "limits": {"maxOutputBytes": 16777216, "maxTimeoutMs": 3600000, "maxChunkBytes": 8388608},
  "fsRoots": ["/home/box", "/workspace", "/tmp"]
}
```
On a fork port `fork` is `{"id":N,"port":14000+N,"display":":<10+N>"}`.

### 3.1 Path guard
- Path must be absolute; it is `Clean`ed, then the longest existing prefix is
  symlink-resolved; the result must lie inside one of `fsRoots`
  (`BOXD_FS_ROOTS`, colon-separated, default `/home/box:/workspace:/tmp`).
- Always denied, even if under a root: `/proc`, `/sys`, `/dev`, `/etc/shadow`,
  `/etc/gshadow`, `/etc/sudoers*`, `/run/boxd` (boxd's own state), and the token file.
- `NUL` bytes or empty paths → `400`. Violations → `403 path_forbidden`.
- The guard applies to file routes and to `exec.cwd`. (Exec'd processes run as
  the unprivileged `box` user; the guard does not sandbox what a command does.)

### 3.2 `POST /v1/exec` — run to completion
Request:
```json
{
  "cmd": "echo hi",                 // string → /bin/sh -c <cmd>;  or array → argv, no shell
  "cwd": "/home/box",               // optional, default $HOME of the box user (fork: its dir)
  "env": {"FOO": "bar"},            // optional, merged over the daemon's base env
  "stdin": "aGVsbG8=",              // optional base64, written then closed
  "timeoutMs": 120000,              // optional, default 120000, max 3600000
  "maxOutputBytes": 1048576         // optional per stream (stdout and stderr each), default 1 MiB, max 16 MiB
}
```
Response `200`:
```json
{
  "id": "x-9f2c…",
  "stdout": "hi\n",
  "stderr": "",
  "stdoutBase64": false,            // true when the stream was not valid UTF-8 → field is base64
  "stderrBase64": false,
  "exitCode": 0,                    // -1 when killed by a signal / never started
  "signal": null,                   // e.g. "killed", "terminated"
  "timedOut": false,
  "cancelled": false,
  "truncated": false,               // true if either stream hit maxOutputBytes
  "durationMs": 4
}
```
A command that cannot start (missing binary in argv mode) returns `200` with
`exitCode:-1` and the reason in `stderr`; a non-zero exit is NOT an HTTP error.

Process control: every command runs in its **own process group**. On timeout or
cancel boxd sends `SIGTERM` to the whole group, then `SIGKILL` after a 2 s
grace. Output beyond `maxOutputBytes` is discarded (the process keeps running).

### 3.3 `POST /v1/exec/stream` — streaming
Same request body plus optional `"id"` (client-chosen, `[A-Za-z0-9._-]{1,64}`;
otherwise generated). Response is `200` `application/x-ndjson`, one JSON object
per line, flushed as produced:
```
{"type":"start","id":"job1","pid":4242}
{"type":"stdout","data":"aGkK"}
{"type":"stderr","data":"…"}
{"type":"exit","exitCode":0,"signal":null,"timedOut":false,"cancelled":false,"truncated":false,"durationMs":12}
```
`data` is always base64. `exit` is always the last frame (or `{"type":"error","error":{…}}`
if the process could not start). If the client disconnects before `exit`, the
process group is killed.

### 3.4 Exec control
| Route | Body | Response |
|---|---|---|
| `GET /v1/exec` | — | `{"execs":[{"id","pid","cmd","cwd","startedAtMs","streaming"}]}` (running only) |
| `POST /v1/exec/{id}/cancel` | `{"signal":"TERM"\|"KILL"}` optional, default TERM (then KILL after 2 s) | `{"ok":true}` / `404` |
| `POST /v1/exec/{id}/stdin` | `{"data":"<b64>","eof":false}` | `{"ok":true}` / `404` (only for `/v1/exec/stream` jobs started with `"interactive":true`, which keeps stdin open) |

### 3.5 Files
Chunk limit: decoded `data` ≤ `maxChunkBytes` (8 MiB). Default read length 1 MiB.

| Route | Request | Response |
|---|---|---|
| `GET /v1/files/stat?path=P[&hash=1]` | — | `{"path","exists":true,"type":"file"\|"dir"\|"symlink"\|"other","size","mode":"0644","mtimeMs","sha256"?}`; missing file → `200 {"path","exists":false}` |
| `GET /v1/files/list?path=P[&hidden=1]` | — | `{"path","entries":[{"name","type","size","mode","mtimeMs"}]}` sorted by name; dot-files only with `hidden=1` |
| `POST /v1/files/read` | `{"path","offset":0,"length":1048576}` | `{"path","offset","length","size","eof","data":"<b64>","sha256":"<hex of this chunk>"}` |
| `POST /v1/files/write` | see below | `{"path","offset","written","size","sha256":"<hex of chunk>","fileSha256"?}` |
| `POST /v1/files/mkdir` | `{"path","parents":true,"mode":"0755"}` | `{"ok":true}` |
| `POST /v1/files/remove` | `{"path","recursive":false}` | `{"ok":true}` (missing → `404`; removing a root itself → `403`) |
| `POST /v1/files/move` | `{"from","to","overwrite":false}` | `{"ok":true}` |

`POST /v1/files/write` request:
```json
{
  "path": "/home/box/up.bin",
  "offset": 0,                 // byte offset; writes are idempotent per offset
  "data": "<b64>",
  "sha256": "<hex>",           // optional: sha256 of the decoded chunk; mismatch → 409, nothing written
  "truncate": false,           // true → file is truncated to `offset` before writing (use on chunk 0 to restart)
  "mkdirs": true,              // create missing parent dirs (default true)
  "mode": "0644",              // applied when the file is created
  "final": false,              // true on the last chunk: truncate file to offset+len(data) and…
  "fileSha256": "<hex>"        // …if given, verify the whole file; mismatch → 409 checksum_mismatch (file kept)
}
```
Recommended upload: chunk 0 with `truncate:true`, subsequent chunks at
increasing offsets, last chunk `final:true,fileSha256`. Recommended download:
`stat?hash=1`, then `read` chunks until `eof`, verifying each chunk's `sha256`
and the whole file at the end.

---

## 4. Window service (port 1339, and every fork port)

All coordinates are integer screen pixels of that service's display. Responses
are `{"ok":true}` unless stated. Without a GUI backend every route returns `501`.

| Route | Request | Response |
|---|---|---|
| `GET /health` | — | same as §3 |
| `GET /v1/screen` | — | `{"display":":1","width":1280,"height":800}` |
| `GET /v1/screenshot?format=png\|jpeg&quality=80&scale=1.0` | — | image bytes (`image/png` or `image/jpeg`), headers `X-Screen-Width`, `X-Screen-Height`. `scale` in (0,1] downsizes. |
| `GET /v1/cursor` | — | `{"x","y"}` |
| `POST /v1/mouse/move` | `{"x","y"}` | ok |
| `POST /v1/mouse/click` | `{"x"?,"y"?,"button":"left"\|"middle"\|"right","count":1}` (moves first when x,y given) | ok |
| `POST /v1/mouse/double` | `{"x"?,"y"?,"button":"left"}` | ok |
| `POST /v1/mouse/down` / `POST /v1/mouse/up` | `{"button":"left"}` | ok |
| `POST /v1/mouse/drag` | `{"fromX","fromY","toX","toY","button":"left","durationMs":300}` | ok |
| `POST /v1/mouse/scroll` | `{"x"?,"y"?,"dx":0,"dy":3}` (wheel notches; +dy = down, +dx = right) | ok |
| `POST /v1/keyboard/key` | `{"keys":"ctrl+shift+t"}` or `{"keys":["ctrl+l","Return"]}` (X keysym names joined by `+`) | ok |
| `POST /v1/keyboard/type` | `{"text":"hello","delayMs":12}` | ok |
| `GET /v1/windows` | — | `{"windows":[{"id":"0x1a00007","title","x","y","width","height","focused","pid"?}]}` |
| `POST /v1/windows/{id}/focus` | — | ok / `404` |

Coordinate/size validation: outside the screen → `400`. `text` ≤ 64 KiB.

---

## 5. Forks (sub-agent instances)

A fork is an isolated sibling environment for a sub-agent: its own working
directory (`/home/box/forks/<N>`), its own X display `:<10+N>` (when `gui:true`)
with VNC token `<10+N>` on 6081, and its own listener on `14000+N` exposing
§3 + §4 routes scoped to that environment (default cwd = fork dir, GUI = fork
display). Same bearer token as the parent. Managed on port 1337:

| Route | Request | Response |
|---|---|---|
| `POST /v1/forks` | `{"name"?: "researcher","gui": true,"width":1280,"height":800}` | `201 {"id":N,"name","port":14000+N,"display":":<10+N>"\|null,"vncToken":"<10+N>"\|null,"cwd","gui","createdAtMs"}`; limit reached → `409 conflict` |
| `GET /v1/forks` | — | `{"forks":[…same objects…]}` |
| `GET /v1/forks/{id}` | — | fork object / `404` |
| `DELETE /v1/forks/{id}` | `?purge=1` also deletes the fork dir | `{"ok":true}`; kills every process group started through the fork, stops its display, closes its port |

The lowest free N is reused. Forks do not survive a boxd restart (dirs do).

---

## 6. noVNC (port 6081)

- `http://<box>:6081/vnc.html?path=websockify%3Ftoken%3D<D>&autoconnect=1&resize=remote`
  — static noVNC + websockify with a token file maintained by boxd
  (`/run/boxd/vnc-tokens`, lines `<D>: 127.0.0.1:<5900+D>`). Main desktop token
  is `1`; fork N is `10+N`.
- `http://<box>:6080/vnc.html?autoconnect=1` always shows display `:1`.
- The Host maps its `/vnc/desktop/*` to 6080 (or 6081 token 1) and `/vnc/fork/*`
  to 6081 with the fork's token.
- VNC itself has no password inside the Box (bound to 127.0.0.1); access
  control is the Host's ticket on `/vnc/*`.

---

## 7. Configuration (boxd)

| Env / flag | Default | Meaning |
|---|---|---|
| `BOXD_TOKEN` / `-token` | — (required) | Bearer token. |
| `BOXD_TOKEN_FILE` / `-token-file` | — | Read token from file (trimmed). |
| `BOXD_EXEC_ADDR` / `-exec-addr` | `0.0.0.0:1337` | Exec listener. |
| `BOXD_WINDOW_ADDR` / `-window-addr` | `0.0.0.0:1339` | Window listener (`off` disables). |
| `BOXD_FS_ROOTS` / `-fs-roots` | `/home/box:/workspace:/tmp` | Path-guard roots. |
| `BOXD_HOME` / `-home` | `$HOME` | Default cwd. |
| `BOXD_GUI` / `-gui` | `x11` on linux, `fake` elsewhere | `x11`, `fake`, `none`. |
| `BOXD_DISPLAY` / `-display` | `:1` | Main display. |
| `BOXD_FORK_BASE_PORT` / `-fork-base-port` | `14000` | Fork port base. |
| `BOXD_FORK_MAX` / `-fork-max` | `8` | Max simultaneous forks. |
| `BOXD_FORK_BIND` / `-fork-bind` | `0.0.0.0` | Fork listener host. |
| `BOXD_VNC_TOKEN_FILE` | `/run/boxd/vnc-tokens` | websockify token file. |
| `BOXD_XSERVER` | `Xvnc` | Command used to start fork displays. |

## 8. Host-side client checklist
1. `GET /health` (no auth) until `ready:true`; then authenticated `/health` for capabilities.
2. Use `/v1/exec` for short commands, `/v1/exec/stream` (+ `cancel`) for long ones.
3. Upload/download via chunked `/v1/files/write` / `/v1/files/read` with sha256.
4. Computer-use: `/v1/screenshot` + `/v1/mouse/*` + `/v1/keyboard/*` on 1339.
5. Sub-agents: `POST /v1/forks` → talk to `14000+N`; `DELETE` when done.
