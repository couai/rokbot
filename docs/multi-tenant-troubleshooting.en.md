# Multi-User (Multi-Tenant) Troubleshooting Guide

This guide lists concrete errors observed in real multi-tenant deployments, their root causes, and copy-pasteable fixes. For general feature documentation, see [Multiple users (multi-tenant)](multi-tenant.en.md).

---

## 1. Clicking "Start box" or calling `/admin/api/users/<id>/box/start` returns 503 (previously 500 `ENOENT`)

### What you see (and why the default notice is normal)
- **Not a misconfiguration by default**: The standard image-mode `host` container is hardened (`cap_drop: ALL`, `no-new-privileges:true`), built with `WITH_DOCKER_CLI=0`, and has no `/var/run/docker.sock` mount. Therefore the Users page shows a neutral informational banner ("By default, the containerized Host does not manage Boxes directly") with expandable setup instructions rather than a warning alert.
- `boxRuntime` on `GET /admin/api/tenant-settings` and `GET /admin/api/users` reports `reasonCode: "docker-cli-missing"` and `expectedInContainer: true`.
- Clicking **Start Box** or calling `POST /admin/api/users/<id>/box/start` before enabling a Box provider still truthfully returns **HTTP 503** (`code: "tenant-box-unavailable"`; previously HTTP 500 `ENOENT`), because the container genuinely cannot launch Boxes yet.

### How to enable per-user Boxes (pick one)
1. **Recommended: Configure an external box manager service**
   Set the manager URL and optional bearer token in `.env` and restart:
   ```bash
   ROKBOT_BOX_MANAGER_URL=http://host.docker.internal:19090
   ROKBOT_BOX_MANAGER_TOKEN=your-strong-shared-token
   ```
   ```bash
   rokbot up
   ```
   The external service implements `POST /boxes/:userId/start` (returning optional `{ endpoint, port, containerName, networkName }`) and `POST /boxes/:userId/stop` (accepting `removeNetwork`).
2. **Source / host-native mode**: Run the Host process directly on a host machine that has the Docker CLI and daemon access.
3. **Let the containerized Host manage Docker directly (security trade-off: `docker.sock` grants host-root equivalence)**:
   - Build a Host image with the Docker CLI included (`WITH_DOCKER_CLI=1`):
     ```bash
     python3 host/release/build-docker.py --with-docker-cli --image rokbot-host:box-manager
     # Or directly: docker build --build-arg WITH_DOCKER_CLI=1 -f host/release/Dockerfile.host ...
     ```
   - Point `.env` to the new image and set `ROKBOT_DOCKER_GID` to your host socket GID (`stat -c '%g' /var/run/docker.sock` on Linux):
     ```env
     ROKBOT_HOST_IMAGE=rokbot-host:box-manager
     ROKBOT_DOCKER_GID=999
     ```
   - Uncomment `group_add` and `- /var/run/docker.sock:/var/run/docker.sock` under `services.host` in `host/release/docker-compose.images.yml`:
     ```yaml
     services:
       host:
         group_add:
           - "${ROKBOT_DOCKER_GID:-999}"
         volumes:
           - host-data:/data
           - /var/run/docker.sock:/var/run/docker.sock
     ```
   - Recreate the stack: `docker compose --env-file .env -f docker-compose.images.yml up -d` (or `rokbot up`).
   - **Security warning**: Mounting `/var/run/docker.sock` gives the Host container full control over the host Docker daemon (equivalent to root on the host). Evaluate the risk first and prefer `ROKBOT_BOX_MANAGER_URL` for internet-facing deployments.

### Sub-error quick reference (`box/start` 503 top-level `code: "tenant-box-unavailable"`; inspect `boxRuntime.reasonCode`)
- `docker-cli-missing` (`spawn docker ENOENT`, `expectedInContainer: true`): expected default when running the hardened Host container without `WITH_DOCKER_CLI=1`. Configure `ROKBOT_BOX_MANAGER_URL`, run Host directly on the host machine, or follow option 3 above.
- `docker-socket-permission` (`permission denied`, `expectedInContainer: false`): container user lacks permission on `/var/run/docker.sock`. Check `ROKBOT_DOCKER_GID` / `group_add`, or switch to `ROKBOT_BOX_MANAGER_URL`.
- `docker-daemon-unreachable` (`Cannot connect to the Docker daemon`, `expectedInContainer: false`): Docker daemon is stopped or `/var/run/docker.sock` is not mounted.
- `box-image-missing` (`找不到 Box 镜像`, `expectedInContainer: false`): `ROKBOT_BOX_IMAGE` is missing on the Docker host. Verify with `docker image inspect <image>`.

---

## 2. `rokbot tenants status` / `rollback` fails with `"[object Object]" is not valid JSON`

### Symptom
Running `rokbot tenants status` or `rokbot tenants rollback` exits with code 1:
```text
错误："[object Object]" is not valid JSON
```

### Root cause
Older `scripts/cli/lib/ops.mjs` passed the `{ status, stdout, stderr }` object returned by `capture()` directly into `JSON.parse()`.

### Fix
Upgrade to the fixed CLI and run:
```bash
node bin/rokbot.mjs tenants status --home <instance-dir> --json
node bin/rokbot.mjs tenants rollback --home <instance-dir> -y
```

---

## 3. Rollback reports `mergedMemoryFiles: 0` and memory files are missing from the legacy directory

### Symptom
Running `host/tools/host-tenant.mjs rollback --data-dir /data` merges `library/` files, yet reports `mergedMemoryFiles: 0` and `/data/runtime/host-data/user-memory/` stays empty.

### Root cause
Multi-tenant data uses **two separate root directories**:
- `ROKBOT_DATA_DIR` (default `/data`): stores `tenants.json`, `tenants/<id>/library/`, `tenants/<id>/notes/`.
- `ROKBOT_HOST_DATA_DIR` (default `/data/runtime/host-data` in image mode; `<dataDir>/host-data` in bare source mode): stores `tenants/bot-owners.json` and `tenants/<id>/user-memory/`.

Older `host-tenant.mjs` ignored `ROKBOT_HOST_DATA_DIR` and looked in `/data/host-data`.

### Fix
- Use the updated `host-tenant.mjs` (honors `ROKBOT_HOST_DATA_DIR` / `GROKBOT_HOST_DATA_DIR` / `ROKBOT_STATE_DIR` and auto-detects `<dataDir>/runtime/host-data`), or pass both flags explicitly:
  ```bash
  node host/tools/host-tenant.mjs rollback \
    --data-dir /data \
    --host-data-dir /data/runtime/host-data
  ```

---

## 4. Where does member data go during rollback, and how are filename collisions handled?

- Rollback merges **every user's** `user-memory/`, `library/`, and `notes/` back to the legacy directories and reports per-user counts.
- Library files live under `library/<agentId>/<file>` (UUIDs never collide across users).
- If a member has a memory or note file with the **same relative path** as the primary administrator (`default`) and different contents (for example `profile.md`), the primary user's file is preserved and the member's copy is placed under `user-memory/merged-from-<userId>/` or `notes/merged-from-<userId>/` (counted in `conflictFiles`).

---

## 5. Does restarting the same Host after rollback undo `rolled_back`? How do I re-migrate?

- After the fix, `TenantStore.load()` respects `rolled_back` across restarts and **does NOT automatically re-migrate**.
- When you are ready to return to multi-tenant mode and bring forward any files written to legacy paths while rolled back, run:
  ```bash
  rokbot tenants migrate --home <instance-dir> -y
  ```
  Or directly in source mode:
  ```bash
  node host/tools/host-tenant.mjs migrate --data-dir <dataDir> --host-data-dir <hostDataDir>
  ```

---

## 6. Member receives HTTP 403 at `/admin` or `/local/model`

- **Expected security behavior**: The Host admin console and model provider credentials/routes are restricted to administrators.
- Members should sign in via the desktop app, mobile app, or web client (`/web/login`, linked directly from the 403 notice and login error).
- Members can still read non-sensitive inherited Host settings via `POST /api/getHostSettings` and update their own `userTimeZone`, `displayName`, and password (`POST /local/account/password`).

---

## 7. `user.box.image` shows `rokbot-box:latest`, or `rokbot init` fails pulling a local-only image

1. **`user.box.image` shows `rokbot-box:latest`**: Ensure `docker-compose.images.yml` (or `compose.yaml`) includes `ROKBOT_BOX_IMAGE: ${ROKBOT_BOX_IMAGE:-}` under `services.host.environment`, set `ROKBOT_BOX_IMAGE` in `.env`, and run `rokbot up`.
2. **`rokbot init --mode image` fails pulling a local tag** (such as `rokbot-box-input:7891cb0`): pass `--no-pull` when initializing with locally built/loaded images:
   ```bash
   rokbot init --mode image --no-pull --host-image <host-image> --box-image <box-image>
   ```

---

## 8. Quick read-only diagnostic commands

```bash
# 1. Inspect instance & container health
rokbot status --home <instance-dir> --json

# 2. Inspect multi-tenant migration state (non-mutating)
rokbot tenants status --home <instance-dir> --json

# 3. Inspect effective container env vars and both tenant roots
docker exec <host-container> env | grep -E 'ROKBOT_(DATA_DIR|HOST_DATA_DIR|BOX_IMAGE|BOX_MANAGER)'
docker exec <host-container> ls -la /data/tenants /data/runtime/host-data/tenants
```
