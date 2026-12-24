# 插件系统与开发指南 (Plugins)

RokBot 内置插件引擎与插件市场，支持扩展工具、实时事件桥接与嵌入式 WebUI。

## 内置插件

- **`agy-remote`（反重力远程）**：通过 Host 代理本地远程控制台（默认探测 `127.0.0.1:55999` 或 `ROKBOT_AGY_REMOTE_URL`），自动注入路径挂载垫片、转发 WebSocket，并将任务完成事件桥接至 RokBot 通知流。

## 安全模型

- **一次性 UI Ticket**：客户端打开插件 WebUI 前先请求 `POST /local/plugins/ui-ticket`，凭短期票据兑换仅限该插件作用域的 HttpOnly Session Cookie。
- **来源校验**：代理响应按需重写安全响应头，同时拒绝非局域网/回环的不安全上游地址。
- **开关持久化**：插件启用状态与配置均通过 Host 持久化存储，随时可在插件市场热切换。

## 第三方热插拔注册表（Hot-Plug）

- Host 在每次 `GET /local/plugins/marketplace` 时读取 `plugin_registries` 列表并拉取远程 HTTPS 注册表（8s 超时、60s 内存缓存，单个源失败不影响其他源）。
- 支持安装内联 `bundle` 或 `bundleUrl` + `sha256` 校验的第三方插件包，文件校验通过后写入 `<dataDir>/plugins/<id>/`（限制最多 40 个文件、总大小不超过 2MB，拒绝绝对路径、`..`、反斜杠与 NUL 字节）。
- **静态资源托管**：`GET /plugin-ui/:id/...` 仅对 `<dataDir>/plugins/<id>/ui/` 下的静态资源进行路径安全解析与沙箱响应。
- **不执行服务端第三方代码**：`host` 不在服务器端动态 `import()` 第三方插件 JS；需要本机执行的扩展（如 `agy-remote` 桌面控制面板）在桌面端插件宿主机中运行。
- 卸载时自动删除对应的 `<dataDir>/plugins/<id>/` 目录。

## 编写自定义插件

每个插件包含清单文件与入口模块，通过插件市场或第三方注册表安装：

1. 定义 `id`、`name`（`zh`/`en`）、`description`、`version`、`category`、`hasUi` 与 `platforms`。
2. 暴露 `tools`（供 Bot 调用的工具 Schema）、`call(request)` 与 `handleCommand(command, args)`。
3. 如提供界面，可随包携带静态前端资源，由 Host 统一代理与鉴权。

## 相关接口

- `GET /local/plugins` — 列出已安装插件及运行状态
- `GET /local/plugins/marketplace` — 搜索插件市场
- `POST /local/plugins/ui-ticket` — 申请插件 WebUI 一次性票据
- `POST /local/plugins/marketplace/toggle` — 启用/禁用插件
- `PATCH /local/plugins/:id/config` — 更新插件配置
