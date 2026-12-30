# 服务端部署与运维指南 (Deployment)

RokBot 将控制面（`@rokbot/host`）与执行面（`box`）解耦，支持 **4 种弹性部署模式**（`local` / `host` / `remote` / `none`），并支持按 Bot / 按用户混搭路由。

## 1. 四种部署模式资源占用与能力对照

| 部署模式 | `ROKBOT_BOX_MODE` | 架构组成 | 最低资源 | 推荐资源 | Shell / FS | GUI / 浏览器 / noVNC | 隔离级别 | 典型场景 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **容器 Box**（默认推荐） | `local` | Docker `host` + 隔离 `boxd` 桌面容器 | **2 vCPU / 4 GB RAM** / ~6–10 GB 磁盘 | **4 vCPU / 8 GB RAM** / 20 GB+ 磁盘 | 完整隔离 Linux Shell + 工作区 FS | 完整 Linux GUI + Chromium（内置反爬伪装与 Cookie 持久化）+ Office 套件 + noVNC + 最多 8 个 Fork 桌面 | 强隔离（独立容器） | 个人自托管、团队生产环境 |
| **宿主机模式** | `host` | 免 Docker，Host 直跑（`HostLocalBoxClient`），部署机即 Box | **1 vCPU / 512 MB–1 GB RAM** / ~300–500 MB 磁盘 | **2 vCPU / 2 GB+ RAM** | 直连宿主机工具链（Git / Node / Python / Xcode / GPU） | 可选：需图形会话并显式开启 `hostGuiEnabled`；noVNC 需外部 `hostVncUrl` | 进程级约束（无容器隔离） | Mac mini、闲置电脑、免 Docker 环境 |
| **远程 Box 池** | `remote` | 轻量 Host 常驻 VPS/NAS，调度一台或多台远程 `boxd` | Host：**1C / 512 MB–1 GB**<br/>每台 Box：**2C / 4 GB** | Host：**1C / 1 GB**<br/>每台 Box：**4C / 8 GB+** | 与容器 Box 100% 一致（可接多台） | 与容器 Box 100% 一致（GUI / CDP / noVNC / Fork） | 强隔离（主机级分离） | 低价 VPS Host + 高性能计算节点、多租户隔离 |
| **No-Box 模式** | `none` | 仅运行 `@rokbot/host`，禁用服务端云电脑 | **1 vCPU / 512 MB RAM** / ~300 MB 磁盘 | **1 vCPU / 1 GB RAM** | 关闭（返回 `E_NO_BOX`） | 关闭 | 最高（零服务端命令执行） | 1C512M–1G VPS、纯 AI 对话/语音/画布、严禁服务端执行命令 |

> **说明**
> - **内存参考**：`none` 常驻约 100–200 MB；`host` 常驻约 120–250 MB；`local`（`host + box`）空载约 550–900 MB，Chromium/Playwright 并发峰值约 1.5–3 GB（Compose 默认 `shm_size: 1gb`）。内置 Box 配额预设为 `standard: 2C4G`、`high: 4C8G`。
> - **核心 AI 能力在 4 种模式下全部可用**：多 Bot 团队与群聊、Markdown 记忆、API/OAuth 路由（最多 12 级备用）、用量统计、实时语音通话、HTML/JS Canvas、插件、审批与桌面端本地授权工具均不受 Box 模式影响。
> - **支持按 Bot / 按用户混搭**：在 `/admin/` 或 `rokbot` TUI 中可为不同 Bot 或用户单独指定 `executionBoxId`（某台 Box ID、`host` 或 `none`），无需重装或重启。

---

## 2. 按模式快速部署

### A. 使用 `npx rokbot`（推荐，免克隆）

```bash
# 打开全屏交互式 TUI（Node.js >= 20，零运行时依赖）
npx rokbot

# 或按模式一键初始化并启动：
npx rokbot init --mode docker --box-mode local --start   # 1) 容器 Box（默认推荐）
npx rokbot init --mode native --box-mode host --start    # 2) 宿主机模式（免 Docker）
npx rokbot init --mode native --box-mode none --start    # 3) No-Box 模式（超轻量）
```

### B. 容器 Box 模式（Docker Compose）

`box/docker-compose.yml` 提供开箱即用的 `host` + `box` 组合：

```bash
# 方式 1：直接拉取 GHCR 预构建多架构镜像（最快，推荐）
cd box
docker compose pull && docker compose up -d

# 方式 2：直接从当前源码本地构建（packages/host/Dockerfile 会在缺少 dist/ 时自动通过 pnpm 构建）
cd box
docker compose up -d --build
```

启动完成后访问：
- Web 客户端：`http://<你的地址>:18990/web/`
- 管理后台：`http://<你的地址>:18990/admin/`

### C. 宿主机模式（`ROKBOT_BOX_MODE=host`）

安全护栏默认启用：
- 工作区默认限定在 `ROKBOT_HOST_BOX_WORKSPACE`（未设置时为 `<ROKBOT_DATA_DIR>/host-workspace`）及 `hostAllowedRoots` 白名单目录。
- 自动从子进程环境中剥离 `ROKBOT_ADMIN_PASSWORD`、`ROKBOT_VAULT_KEY`（兼容别名 `ROKBOT_VAULT_MASTER_KEY`）、`ROKBOT_BOX_TOKEN`、`BOXD_TOKEN`。
- 始终拦截 `/proc`、`/sys`、`/dev`、`/etc/shadow`、`/etc/gshadow`、`/etc/sudoers`、`/run/boxd`。
- 完整文件系统访问（`hostFullFs`）默认关闭，需在管理后台显式开启；宿主机 GUI 控制（`hostGuiEnabled`）默认开启（可通过管理后台或 `ROKBOT_HOST_BOX_GUI=0` / `false` / `off` 关闭）；noVNC 需自备外部 `hostVncUrl`。

#### 每 Bot 工作目录（`workspaceDir`）与 Shell 沙箱

- 在管理后台的 Execution → Bot Workspace Override 中设置 `workspaceDir`，或调用 `PUT /admin/api/bots/:id/box`。独立工作区内，文件工具和 shell 可读写该 Bot 的工作目录和私有 `host-home`。共享工作区模式还可访问管理员明确指定的 `hostAllowedRoots`。
- 当 `hostFullFs` 关闭时，前台、后台、自动转入后台及流式执行的本机命令默认启用 `workspace-write`。沙箱只额外开放运行所需的系统程序、库和设备，无法读取相邻工作区。临时文件请写入子进程的 `$TMPDIR`，该变量指向 Bot 的私有目录。
- macOS 使用 Seatbelt（`/usr/bin/sandbox-exec`），Linux 需安装 Bubblewrap（`/usr/bin/bwrap`）并允许创建命名空间。沙箱不可用或启动失败时，Host 会拒绝执行命令。Linux 下未挂载的宿主机路径可能显示为文件不存在。
- 设置 `ROKBOT_HOST_SANDBOX=read-only` 可进一步禁止 shell 写入工作区。**只有完全信任命令来源时**才可设置 `ROKBOT_HOST_SANDBOX=0` 或 `off` 关闭默认的 shell 沙箱，文件工具仍受工作区限制。启用 `hostFullFs` 还会放宽文件工具的工作区限制。

#### 宿主机模式开启实时桌面（noVNC + 服务端免弹窗自动鉴权）

1. **仅在本机回环启动 `websockify` + `noVNC`**（切勿绑定 `0.0.0.0`，让所有外部访问都经过 Host 的 `/vnc/desktop/...` 票据鉴权）：
   - **macOS**：开启「系统设置 → 通用 → 共享 → 屏幕共享」（监听 `127.0.0.1:5900`），然后运行：
     ```bash
     websockify --heartbeat=30 --web /path/to/novnc 127.0.0.1:6080 127.0.0.1:5900
     ```
   - **Linux**：启动 `x11vnc -localhost -rfbport 5900`（配合图形会话），再用同一条 `websockify` 命令桥接到 `127.0.0.1:6080`。
2. **在管理后台 `/admin/` 或环境变量中配置地址与自动代登凭据**：
   - `ROKBOT_HOST_BOX_VNC_URL=http://127.0.0.1:6080`
   - `ROKBOT_HOST_BOX_VNC_USERNAME=<系统账号>`（macOS 屏幕共享 ARD 认证必填；传统 VncAuth 可留空）
   - `ROKBOT_HOST_BOX_VNC_PASSWORD=<VNC 或系统登录密码>`
3. 配置密码后，RokBot Host 会在 WebSocket 代理握手阶段**于服务端自动完成 Apple ARD（type 30）或 RFC 6143 VncAuth（type 2）鉴权**，密码永不下发到浏览器或客户端，打开云电脑即直连桌面；未配置服务端凭据时，客户端会自动收起遮罩并放行 `#noVNC_credentials_dlg` / `#noVNC_password_dlg` 供手动输入。

### D. 远程 Box 池模式（`ROKBOT_BOX_MODE=remote`）

1. 在算力节点启动 `box` 容器，并配置强随机 `BOXD_TOKEN`（推荐通过内网、Tailcat 或 HTTPS 反代访问）。
2. 在 Host 节点设置 `ROKBOT_BOX_MODE=remote`，并在管理后台 `/admin/` 注册远程 Box 节点（支持 `local` / `remote` / `instabox` 类型）及对应 `execUrl` / `windowUrl` / `vncUrl` / `token`。
3. 可为每个 Bot 或每个租户用户单独绑定不同的远程 Box（或设为 `host` / `none`）。

### D2. Instabox 云电脑一键接入（新版原生镜像 + 闲置自动休眠）

新版 Host 默认将 Instabox 切换为自研镜像 **`ghcr.io/hongfaqiu/rokbot-box:latest`**（内置 Office 套件与反爬伪装/Cookie 持久化），并通过回环网关避让 Instabox VM 自带的 `1337/1338/1339` 端口。Host 对所有 `instabox` 及 `.instabox.tech` 节点自动跳过被动健康轮询，避免阻止机器 30 分钟闲置自动休眠；完整步骤与旧版升级方式见 [docs/INSTABOX.md](./INSTABOX.md)。

### E. No-Box 模式（`ROKBOT_BOX_MODE=none`）

仅部署 `@rokbot/host` 并设置 `ROKBOT_BOX_MODE=none`（也兼容别名 `disabled` / `off` / `no-box` / `nobox`）。服务端所有云 Shell / 文件 / 云浏览器 / noVNC 调用会返回 `E_NO_BOX`；已配对的 RokBot 桌面端仍可在用户显式授权的本地目录内执行本地工具。

---

## 3. 常用环境变量

| 变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `PORT` | `18990` | Host 监听端口 |
| `HOST` | `127.0.0.1`（native）/ `0.0.0.0`（Dockerfile） | Host 进程监听地址（native 模式下 `rokbot init --listen` 会写入 `HOST` 与 `ROKBOT_LISTEN_ADDRESS`） |
| `ROKBOT_BIND_IP` | `0.0.0.0` | **仅 Docker Compose**：宿主机侧端口发布地址（见 `box/docker-compose.yml`），Host 进程本身不读取 |
| `ROKBOT_DATA_DIR` | `/data` | SQLite、记忆、附件与插件数据目录 |
| `ROKBOT_PUBLIC_URL` | - | 对外可访问的 Host 基地址（用于分享链接与 OAuth 回调） |
| `ROKBOT_ADMIN_PASSWORD` | - | 首次初始化管理员密码 |
| `ROKBOT_VAULT_KEY` | 自动生成 `<dataDir>/vault.key` | Vault 主密钥（64 位十六进制或口令；兼容旧别名 `ROKBOT_VAULT_MASTER_KEY`，子进程环境自动剥离） |
| `ROKBOT_BOX_MODE` | `local`（Compose） / `host`（CLI native） | 全局 Box 模式：`local`、`remote`、`host`、`none` |
| `ROKBOT_HOST_BOX_WORKSPACE` | `<dataDir>/host-workspace` | 宿主机模式默认工作目录 |
| `ROKBOT_HOST_PER_AGENT_WORKSPACE` | `shared` | 宿主机模式工作区隔离策略：`shared`（共享）或 `isolated`（按 Bot 隔离） |
| `ROKBOT_HOST_BOX_ROOTS` | - | 宿主机模式额外白名单目录（按系统路径分隔符 `:` / `;` 分隔） |
| `ROKBOT_HOST_BOX_FULL_FS` | `false` | 宿主机模式设为 `1` / `true` 时放宽文件工具工作区限制 |
| `ROKBOT_HOST_BOX_GUI` | `true` | 宿主机模式 GUI 控制开关（设为 `0` / `false` / `off` 关闭） |
| `ROKBOT_HOST_BOX_VNC_URL` | - | 宿主机模式本机 noVNC 服务地址（如 `http://127.0.0.1:6080`） |
| `ROKBOT_HOST_BOX_VNC_USERNAME` | - | 宿主机模式 noVNC 服务端自动鉴权用户名（macOS ARD 必填） |
| `ROKBOT_HOST_BOX_VNC_PASSWORD` | - | 宿主机模式 noVNC 服务端自动鉴权密码（仅服务端使用，不下发客户端） |
| `ROKBOT_BOX_EXEC_URL` | `http://box:1337` | `boxd` 执行服务地址（`local` / `remote` 模式） |
| `ROKBOT_BOX_WINDOW_URL` | `http://box:1339` | `boxd` 窗口/GUI 服务地址（`local` / `remote` 模式） |
| `ROKBOT_BOX_DESKTOP_VNC_URL` | `http://box:6080` | 桌面主屏 noVNC 服务地址（`local` / `remote` 模式） |
| `ROKBOT_BOX_VNC_URL` | `http://box:6081` | Fork 窗口 noVNC 服务地址（`local` / `remote` 模式） |
| `ROKBOT_BOX_TOKEN` | - | Host 与 Box 之间的鉴权令牌（生产环境务必修改） |
| `ROKBOT_TTS_URL` | - | 可选 TTS 语音合成接口 |
| `ROKBOT_TTS_API_KEY` | - | 可选 TTS API Key |
| `ROKBOT_AGY_REMOTE_URL` | `auto` | 可选 `agy-remote` 上游代理地址 |
| `TZ` | `Asia/Shanghai` | 容器时区 |

---

## 4. 模型配置（热生效）

- 在客户端 **设置 → 模型** 或 `/admin/` 中添加服务商（支持 OpenAI / Anthropic 兼容 API Key 及 OAuth 授权接入）。
- 可为每个 Bot 单独指定专属主模型、推理深度与最多 12 个备用模型；切换即时生效，**无需重启 Host**。

---

## 5. Tailcat P2P 远程直连部署（Docker 内置模式 vs 宿主机外置模式）

RokBot 支持通过 Tailcat 实现零公网 IP、免端口映射的端到端加密直连。

### A. Docker 内置模式（Embedded）

新版 `ghcr.io/hongfaqiu/rokbot-host:latest` 镜像已在构建阶段内置静态编译的 `/usr/local/bin/rokbot-tailcat`（含 `ca-certificates`），启用后可直接运行：

1. 在管理后台 **`/admin/` → 设备与连接 → Tailcat P2P 直连网络** 打开开关即可生成 `tailcat://` 链接与二维码。
2. 如需在**旧版镜像**中使用，或挂载自定义编译的二进制：
   ```yaml
   services:
     host:
       environment:
         ROKBOT_TAILCAT_BIN: /usr/local/bin/rokbot-tailcat
       volumes:
         - /path/to/rokbot-tailcat:/usr/local/bin/rokbot-tailcat:ro
   ```

### B. 宿主机外置模式（External Node，推荐 macOS / Docker NAT）

当 Docker NAT 导致 UDP 打洞不稳定时，推荐在宿主机直接运行 `rokbot-tailcat` 节点，仅将**不含私钥**的 `public/` 目录只读挂载给容器：

```bash
# 1. 自动查找或从 GitHub Release 下载并校验 rokbot-tailcat，同时安装 launchd/systemd 自启服务
npx rokbot tailcat install --service --target 127.0.0.1:18990

# 2. 启动外部节点并确认 status=ready
npx rokbot tailcat start
npx rokbot tailcat status
```

在 `docker-compose.yml` 的 `host` 服务中添加：

```yaml
    environment:
      ROKBOT_TAILCAT_EXTERNAL_DIR: /tailcat-public
    volumes:
      - ~/rokbot-tailcat/public:/tailcat-public:ro
```

> **安全提示**：请务必只挂载 `~/rokbot-tailcat/public`（仅包含 `status.json` 与 `link`），**不要**挂载包含身份私钥的 `state/` 目录。

### C. 中继排障（Custom Relay）

若默认 DERP 中继探测失败并提示 `Tailcat relay unavailable`，可显式指定可达中继（如 `tc304a.ipn.dev`）或自定义 HTTPS DERP Map URL：

- **外置模式**：`npx rokbot tailcat config --relay tc304a.ipn.dev && npx rokbot tailcat restart`
- **内置模式**：在管理后台 `/admin/` 的 Tailcat 卡片中填写「自定义 Relay」后保存。

### D. 预编译二进制获取与可复现源码构建

- **预编译发布包**：前往 GitHub Releases 下载对应平台的 `rokbot-tailcat-<os>-<arch>.tar.gz` / `.zip` 及 `SHA256SUMS.txt` 校验（`npx rokbot tailcat install` 默认会自动拉取并校验；使用 `--no-download` / `--config-only` 可仅生成配置，使用 `--binary <路径>` 可指定本地文件）。
- **源码构建**（Go `>= 1.27.1`，详见 `tailcat/README.md`）：
  ```bash
  cd tailcat
  CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags="-s -w" -o bin/rokbot-tailcat ./cmd/rokbot-tailcat
  CGO_ENABLED=0 GOOS=linux GOARCH=arm64 go build -trimpath -ldflags="-s -w" -o bin/rokbot-tailcat ./cmd/rokbot-tailcat
  ```

---

## 6. 数据持久化与备份

Docker Compose 默认挂载以下命名卷：
- `host-data`：数据库、用户记忆（`agents/<id>/memory/`）、上传附件、插件配置
- `box-workspace` / `box-home`：云电脑工作目录与用户主目录

建议定期备份 `host-data` 卷，并妥善保管 `.env` 与管理员凭证。

---

## 7. 从旧版 RokBot Host 迁移

从旧版 Docker Host（如 `rokbot-live-host-1`）、离线备份包（`.tgz` / `.zip` / `backup.py` 目录）或在线旧实例升级迁移到新版 Host 时，支持保留模型路由与 API Key、多用户与设备、Bot 与群聊、历史对话及非文本卡片、附件/资产、定时与 Webhook 任务（默认暂停防双跑）、Canvas、技能、连接器、记忆、任务、语音记录与历史用量。

```bash
# 推荐：大型实例 / Docker 迁宿主机（先 --dry-run 预检）
rokbot-host migrate-legacy \
  --from /path/to/legacy-snapshot/data \
  --data /path/to/new-data \
  --conflict overwrite \
  --include-usage \
  --preserve-primary-password \
  --include-devices \
  --rewrite-docker-host
```

小型实例（≤ 500 MB）也可直接在管理后台 **`/admin/` → 备份与诊断 → 旧版迁移** 中通过「在线一键迁移」或上传备份包完成。完整的零停机并行迁移步骤、Docker 排除缓存清单、逐库 `quick_check`、macOS 外接盘 `launchd` 避坑与回滚方案见 **[docs/MIGRATION.md](./MIGRATION.md)**。
