# Instabox 云电脑接入与升级指南（新版原生镜像）

RokBot 新版 Host 已将 Instabox 部署从旧版 `box-7891cb0` 镜像彻底切换为自研多架构镜像 **`ghcr.io/hongfaqiu/rokbot-box:latest`**（内置 Go `boxd` `rokbot-box/v1`、LibreOffice / Poppler / Python Office 套件，以及 Chromium 反爬伪装与 Cookie 持久化守护进程），并内置了**闲置自动休眠**保护（移植自 PR #324）。

---

## 1. 架构说明

Instabox VM 自身占用了 `1337 / 1338 / 1339` 端口，因此新版一键接入脚本会自动避让这些端口：

```
RokBot Host
   │  HTTPS (Bearer ROKBOT_NODE_TOKEN + __Host-instabox_port_auth Cookie)
   ▼
https://18443-<machine>.instabox.tech
   │  Instabox 私有端口反代
   ▼
127.0.0.1:18443  (rokbot-native-gateway, systemd 托管 + nftables 防护)
   ├─ /v1/screen, /v1/screenshot, /v1/mouse/*, /v1/keyboard/*, /v1/windows, /v1/clipboard
   │     → 127.0.0.1:13390  (rokbot-box window service)
   ├─ 其余 /v1/*
   │     → 127.0.0.1:13370  (rokbot-box exec/files/forks service)
   ├─ /vnc/desktop/* (HTTP + WS)
   │     → 127.0.0.1:16080  (主桌面 noVNC)
   └─ /vnc/fork/* (HTTP + WS)
         → 127.0.0.1:16081  (Fork 子桌面 noVNC)
```

- **镜像默认地址**：`ghcr.io/hongfaqiu/rokbot-box:latest`（可通过管理后台高级选项或 Host 环境变量 `ROKBOT_INSTABOX_BOX_IMAGE` 覆盖）。
- **持久化目录**：若 `/data` 可写，自动挂载 `/data/rokbot-box/{home,workspace}` 到容器 `/home/box` 和 `/workspace`；否则使用 `/srv/rokbot-box/{home,workspace}`。
- **协议校验**：网关只把返回 `{"protocol":"rokbot-box/v1"}` 的端点识别为 `boxd`，不会误连 Instabox VM 自带代理。

---

## 2. 一键接入步骤

1. 登录管理后台 `/admin/` → 左侧 **执行环境** → **一键接入 Instabox 云电脑**。
2. 填入 **Instabox API Key**（`ibk_...`；仅本次请求在内存中使用，**绝不写入数据库或命令行**）。
3. （可选）点击 **查询已有机器** 并选择一台机器 ID；留空则自动创建新机器。
4. （可选）展开 **高级选项**，可调整：
   - `vCPU` / `内存 (MiB)`（默认 `4C / 8192 MiB`）
   - `网关端口`（默认 `18443`）
   - `Box 镜像`（默认 `ghcr.io/hongfaqiu/rokbot-box:latest`）
   - 接入后绑定的指定 Bot / 用户，或设为全局默认 Box
5. 点击 **一键接入**，Host 会自动完成：
   - 拉取并启动 `rokbot-box` 容器（含 Office 套件 + 反爬伪装 + Cookie 持久化）
   - 安装回环安全网关与 `nftables` 防护规则（保留 TCP `22` 端口开放）
   - 发布私有 `18443` 端口并保存边缘 Cookie 与随机 Node Token
   - 验证 `/health` 连通性并写入注册表

---

## 3. 从旧版镜像升级到新版

如果你之前在 Instabox 上跑的是旧版 `box-7891cb0` 镜像：

1. 直接在管理后台 `/admin/` → **执行环境** → **一键接入 Instabox 云电脑** 中填入你的 `ibk_...` Key 和**原机器 ID**，点击 **一键接入** 即可原地部署新版 `rokbot-box` 容器与网关。
2. 如需彻底清理旧版遗留容器，可在该 Instabox 机器内执行：
   ```bash
   docker ps -a --format '{{.Names}}\t{{.Image}}'
   # 确认后停止并移除旧版 rokbot-box / execution-gateway 容器（勿误删 /data 业务数据）
   ```
3. 如果使用自定义快照，推荐优先命名：`rokbot-box-native-v2`、`box-native-root-v2-slim` 或 `box-native-root-v1`（已移除旧版 `box-7891cb0` 优先级）。

---

## 4. 闲置自动休眠机制（对齐 PR #324）

Instabox 免费/按量机型会在无请求 30 分钟后自动进入 `idle` 休眠，而任何发往发布端口的后台心跳或状态轮询都会阻止它休眠或把它提前唤醒。

新版 Host 针对 **所有 `kind = 'instabox'` 的节点** 以及 **主机名以 `.instabox.tech` 结尾的节点** 启用了闲置免探测策略：

- **跳过被动健康轮询**：客户端轮询 `getForeverBoxStatus` / `getBoxRuntimeInfo` 时，Host **不会**向 Instabox 发送 `/health` 请求（返回 `idleProbeSkipped: true`），只读取本地记录的状态，确保闲置机器可以正常自动休眠。
- **按需自动唤醒**：当真正发起工具调用（`ensureBox` / `ensureClientForAgent`）、在后台点击 **测试连接**（`testRegisteredBox`）、运行 **Box 自检**（`doctor`）或打开前台 **VNC 云电脑** 时，才会主动访问 Instabox 端点并唤醒机器。
