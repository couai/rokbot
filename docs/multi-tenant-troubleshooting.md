# 多用户（多租户）排障手册

本文整理多租户部署与运维中真实遇到过的报错、根因与可直接复制执行的修法。功能说明与设计边界见[多用户指南](multi-tenant.md)。

---

## 1. 容器内点击「启动 Box」或调用 `/admin/api/users/<id>/box/start` 报 503（旧版为 500 `ENOENT`）

### 现象与说明
- **默认情况并非故障**：标准镜像部署的 `host` 容器启用了 `cap_drop: ALL` 和 `no-new-privileges:true`，构建时默认 `WITH_DOCKER_CLI=0` 且没有挂载 `/var/run/docker.sock`。因此管理页「用户」页顶部会显示中性说明：**「默认部署下 Host 不直接管理 Box」**（可展开查看开启方法）。
- `GET /admin/api/tenant-settings` 与 `GET /admin/api/users` 的 `boxRuntime` 会返回 `reasonCode: "docker-cli-missing"` 与 `expectedInContainer: true`。
- 在未启用 Box 编排能力的情况下，点击「启动 Box」或调用 `POST /admin/api/users/<id>/box/start` 仍会如实返回 **HTTP 503**（顶层 `code: "tenant-box-unavailable"`，旧版返回 500 `ENOENT`），因为当前容器确实无法启停独立 Box。

### 启用方法（三选一）
1. **推荐：配置外部 Box 管理服务**
   在实例 `.env` 中配置外部管理服务地址与令牌，然后重启生效：
   ```bash
   ROKBOT_BOX_MANAGER_URL=http://host.docker.internal:19090
   ROKBOT_BOX_MANAGER_TOKEN=your-strong-shared-token
   ```
   ```bash
   rokbot up
   ```
   管理服务需实现 `POST /boxes/:userId/start`（返回可选 `{ endpoint, port, containerName, networkName }`）与 `POST /boxes/:userId/stop`（接收 `removeNetwork`）。
2. **源码模式 / 宿主机直跑**：在已安装 Docker CLI 且当前用户有权限访问 Docker daemon 的宿主机直接运行 Host。
3. **让容器内 Host 直接挂载 Docker socket（注意安全代价：`docker.sock` 等同宿主机 Docker 控制权 / 接近 root）**：
   - 使用 `--with-docker-cli` 重新构建包含 Docker CLI 的 Host 镜像：
     ```bash
     python3 host/release/build-docker.py --with-docker-cli --image rokbot-host:box-manager
     # 或直接 docker build --build-arg WITH_DOCKER_CLI=1 -f host/release/Dockerfile.host ...
     ```
   - 在 `.env` 中更新 `ROKBOT_HOST_IMAGE=rokbot-host:box-manager` 并设置宿主机 socket 的 GID（Linux: `stat -c '%g' /var/run/docker.sock`）：
     ```env
     ROKBOT_HOST_IMAGE=rokbot-host:box-manager
     ROKBOT_DOCKER_GID=999
     ```
   - 在 `host/release/docker-compose.images.yml` 的 `services.host` 中取消注释 `group_add` 与 `/var/run/docker.sock` 挂载：
     ```yaml
     services:
       host:
         group_add:
           - "${ROKBOT_DOCKER_GID:-999}"
         volumes:
           - host-data:/data
           - /var/run/docker.sock:/var/run/docker.sock
     ```
   - 执行 `docker compose --env-file .env -f docker-compose.images.yml up -d`（或 `rokbot up`）重建容器。
   - **安全警告**：开启后 Host 容器即可控制宿主机上所有容器（等同宿主机 root 级权限），仅建议在受信任内网或单机可控环境下评估后开启。

### 常见子错误速查（`box/start` 503 顶层 `code: "tenant-box-unavailable"`，细分看 `boxRuntime.reasonCode`）
- `docker-cli-missing`（`spawn docker ENOENT`，`expectedInContainer: true`）：默认容器内未安装 `docker` CLI（正常默认状态）。如需开启每用户 Box，请按上文三选一：配置 `ROKBOT_BOX_MANAGER_URL`、宿主机源码直跑，或使用 `--with-docker-cli` 构建镜像并挂载 `/var/run/docker.sock`。
- `docker-socket-permission`（`permission denied`，`expectedInContainer: false`）：容器内运行用户无权访问 `/var/run/docker.sock`，请核对 `.env` 中的 `ROKBOT_DOCKER_GID` 与 `group_add` 是否匹配宿主机 socket GID，或改用 `ROKBOT_BOX_MANAGER_URL`。
- `docker-daemon-unreachable`（`Cannot connect to the Docker daemon`，`expectedInContainer: false`）：宿主机 Docker 未启动，或未挂载 `/var/run/docker.sock`。
- `box-image-missing`（`找不到 Box 镜像`，`expectedInContainer: false`）：宿主机没有 `.env` 中指定的 `ROKBOT_BOX_IMAGE`，先执行 `docker image inspect <镜像>` 确认或加载镜像。

---

## 2. `rokbot tenants status` / `rollback` 报错 `"[object Object]" is not valid JSON`

### 现象
运行 `rokbot tenants status` 或 `rokbot tenants rollback` 立即退出（exit code 1）：
```text
错误："[object Object]" is not valid JSON
```

### 原因
旧版 `scripts/cli/lib/ops.mjs` 的 `runTenantTool()` 直接把 `capture()` 返回的 `{ status, stdout, stderr }` 对象传给了 `JSON.parse()`。

### 修法
升级到包含修复的版本后重新执行：
```bash
node bin/rokbot.mjs tenants status --home <实例目录> --json
node bin/rokbot.mjs tenants rollback --home <实例目录> -y
```

---

## 3. 回滚输出 `mergedMemoryFiles: 0`，记忆文件没有回到旧路径

### 现象
执行 `node host/tools/host-tenant.mjs rollback --data-dir /data` 时，只合并了 `library/`，`mergedMemoryFiles` 却为 `0`，`/data/runtime/host-data/user-memory/` 下没有出现新文件。

### 原因
多租户存在**两套目录根**：
- `ROKBOT_DATA_DIR`（默认 `/data`）：存放 `tenants.json`、`tenants/<id>/library/`、`tenants/<id>/notes/`；
- `ROKBOT_HOST_DATA_DIR`（镜像模式默认 `/data/runtime/host-data`，裸源码默认 `<dataDir>/host-data`）：存放 `tenants/bot-owners.json` 与 `tenants/<id>/user-memory/`。

旧版 `host-tenant.mjs` 未读取 `ROKBOT_HOST_DATA_DIR`，默认去了 `/data/host-data`。

### 修法
- 使用修复后的版本（会自动读取 `ROKBOT_HOST_DATA_DIR` / `GROKBOT_HOST_DATA_DIR` / `ROKBOT_STATE_DIR`，并在仅存在 `<dataDir>/runtime/host-data` 时自动探测）；
- 或显式指定两个目录：
  ```bash
  node host/tools/host-tenant.mjs rollback \
    --data-dir /data \
    --host-data-dir /data/runtime/host-data
  ```

---

## 4. 回滚后成员（member）数据去哪了？重名文件怎么处理？

### 现象与规则
- 非主用户（例如 `u_0ca22b42...`）的记忆、资料库与笔记在回滚时**也会一并合并**回旧路径，并在 `rokbot tenants rollback` 输出中逐个用户列出。
- 资料库按 `library/<agentId>/<filename>` 存放（`agentId` 为全局唯一 UUID，直接合并）。
- 记忆和笔记若成员与主管理员 `default` 存在**同名但内容不同**的文件（如 `profile.md`）：
  - 主管理员的文件不会被覆盖；
  - 成员的差异文件会写到 `user-memory/merged-from-<用户 id>/` 与 `notes/merged-from-<用户 id>/` 下，同时报告 `conflictFiles` 数量。

---

## 5. 回滚后重启新版 Host，状态会恢复成 `completed` 吗？如何重新迁移？

### 现象与规则
- 修复后，`TenantStore.load()` 启动时会尊重 `rolled_back` 状态，**重启同一新版 Host 不会自动重迁**。
- 如果你想重新切回多租户模式，并把回滚期间写入旧路径的新增/修改文件带回 `tenants/default/`，请显式运行：
  ```bash
  rokbot tenants migrate --home <实例目录> -y
  ```
  或源码模式下直接执行：
  ```bash
  node host/tools/host-tenant.mjs migrate --data-dir <dataDir> --host-data-dir <hostDataDir>
  ```

---

## 6. 成员登录后台报 403，或调用 `/local/model` 报 403

### 现象
- 成员账号在 `/admin` 登录返回 HTTP 403（`code: "member-console-closed"`）。
- 成员客户端调用 `GET /local/model` 或 `PUT /local/model` 返回 HTTP 403（`普通用户跟随管理员的模型配置，不可修改`）。

### 说明与处理
- **这是预期安全设计**：Host 管理后台与模型密钥管理只对 `admin` 开放。
- 成员请使用桌面端、移动端或网页版客户端（`/web/login`，403 页面与登录错误提示均提供直达链接）登录；
- 成员可在客户端通过 `POST /api/getHostSettings` 只读读取非敏感 Host 设置，并可修改自己的 `userTimeZone`、`displayName` 与账号密码（`POST /local/account/password`）。

---

## 7. `user.box.image` 显示为 `rokbot-box:latest`，或 `rokbot init` 拉取本地镜像失败

### 现象与修法
1. **`user.box.image` 显示 `rokbot-box:latest`**：确认 `docker-compose.images.yml`（或 `compose.yaml`）的 `host.environment` 中包含 `ROKBOT_BOX_IMAGE: ${ROKBOT_BOX_IMAGE:-}`，且 `.env` 中已设置 `ROKBOT_BOX_IMAGE`，然后执行 `rokbot up` 重建 `host` 容器。
2. **`rokbot init --mode image` 使用本地构建镜像时 pull 失败**：初始化仅存在于本机的镜像标签（如 `rokbot-box-input:7891cb0`）时，加上 `--no-pull`：
   ```bash
   rokbot init --mode image --no-pull --host-image <host镜像> --box-image <box镜像>
   ```

---

## 8. 常用只读诊断命令

```bash
# 1. 查看 CLI 与容器状态
rokbot status --home <实例目录> --json

# 2. 查看多租户迁移状态（不修改磁盘）
rokbot tenants status --home <实例目录> --json

# 3. 核对容器内实际环境变量与两套数据目录
docker exec <host容器名> env | grep -E 'ROKBOT_(DATA_DIR|HOST_DATA_DIR|BOX_IMAGE|BOX_MANAGER)'
docker exec <host容器名> ls -la /data/tenants /data/runtime/host-data/tenants
```
