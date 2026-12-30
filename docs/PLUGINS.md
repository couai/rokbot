# 插件系统与开发指南 (Plugins)

> 🌐 **Languages:** 中文 (this file) · [English](./PLUGINS.en.md) · [Русский](./PLUGINS.ru.md)

RokBot 内置插件引擎与插件市场，支持扩展工具、实时事件桥接与嵌入式 WebUI。

## 内置插件

当前随 Host 发布的真实内置插件（`packages/host/src/plugins/catalog.ts`）：

- **`agy-remote`（反重力远程）**：通过 Host 代理本地远程控制台（默认探测 `127.0.0.1:55999` 或 `ROKBOT_AGY_REMOTE_URL`），自动注入路径挂载垫片、转发 WebSocket，并将任务完成事件桥接至 RokBot 通知流。
- **`coding-workbench`（编码工作台）**：通过 RokBot 隧道代理远程编码工作台（Codex / Claude Code），桥接任务事件与通知。
- **`markdown-exporter`（Markdown 导出）**：在聊天头部添加按钮，将当前对话导出为 Markdown。
- **`webhook-automator`（Webhook 自动化）**：提供带 SSRF 防护的 `plugin_fire_webhook` 工具。

> 注：此前英文/俄文文档误将 `agent-notes` 列为内置插件；它目前尚未内置。基于声明式 `plugin_state` 的零代码插件能力（包含 `agent-notes` 示例）属于 v3 插件平台路线图（[#623](https://github.com/hongfaqiu/rokbot/issues/623) Phase 1C）。

## 清单与权限规范（`apiVersion: 1 | 2 | 3`）

Host（`packages/host/src/plugins/types.ts`）与 Desktop（`desktop/src/main/plugin-sdk.ts`）现已统一兼容 `apiVersion: 1 | 2 | 3`：

- **`permissions`**：同时兼容 Host 字符串数组（如 `["tools:register", "bot:wake", "notifications", "network:outbound"]`）与 Desktop 对象格式（如 `{ botWake: true, notifications: true, network: ["https://api.example.com"], filesystem: "workspace", shell: false }`）。Host 校验后统一归一化存储为 `string[]`；Desktop 也会将数组格式映射为等效对象权限。
- **`configSchema` / `settingsSchema`**：Host 若未收到 `configSchema` 但存在 `settingsSchema`（数组或带 `properties` 的 JSON Schema 对象），会自动派生 `configSchema` 默认值。
- **`tools[].readOnlyHint`**：`validatePluginManifest()` 会保留 `readOnlyHint` 布尔值（同时兼容 `inputSchema` 作为 `parameters` 回退）。第三方非只读插件工具在未显式配置时默认走审批（`ask`），声明 `readOnlyHint: true` 的工具默认放行。
- **未实现工具/动作错误语义**：Host **不会**动态 `import()` 第三方服务端 JS；若第三方插件声明的 `tools` 或动作在当前 Host 构建中无处理器，除 `ROKBOT_DEMO_LLM=1` 演示模式外，均会显式返回失败（工具返回 `isError: true` 与 `code: "PLUGIN_TOOL_UNIMPLEMENTED"`；动作返回 `ok: false` 与 `code: "PLUGIN_ACTION_UNHANDLED"`）。

## 安全模型

- **一次性 UI Ticket**：客户端打开插件 WebUI 前先请求 `POST /local/plugins/ui-ticket`，凭短期票据兑换仅限该插件作用域的 HttpOnly Session Cookie。
- **来源校验**：代理响应按需重写安全响应头，同时拒绝非局域网/回环的不安全上游地址。
- **触发器权限强制**：`PluginTriggerEngine` 直接查询 `PluginEngine` 的实时启用状态与归一化权限。已停用的插件无法唤醒 Bot 或发送通知；已安装的第三方插件必须显式声明 `bot:wake` / `notifications`（对象格式等效 `botWake: true` / `notifications: true`），否则返回 `permission_denied`（Fail-Closed）。
- **开关持久化**：插件启用状态与配置均通过 Host 持久化存储，随时可在插件市场热切换。

## 第三方热插拔注册表（Hot-Plug）

- Host 在每次 `GET /local/plugins/marketplace` 时读取 `plugin_registries` 列表并拉取远程 HTTPS 注册表（8s 超时、60s 内存缓存，单个源失败不影响其他源）。
- 支持安装内联 `bundle` 或 `bundleUrl` + `sha256` 校验的第三方插件包，文件校验通过后写入 `<dataDir>/plugins/<id>/`（限制最多 40 个文件、总大小不超过 2MB，拒绝绝对路径、`..`、反斜杠与 NUL 字节）。
- **静态资源托管**：`GET /plugin-ui/:id/...` 仅对 `<dataDir>/plugins/<id>/ui/` 下的静态资源进行路径安全解析与沙箱响应。
- **执行边界**：`host` 不在服务器端动态 `import()` 第三方插件 JS；需要本机执行的扩展（如 `agy-remote` 桌面控制面板）在桌面端插件宿主机中运行。
- 卸载时自动删除对应的 `<dataDir>/plugins/<id>/` 目录。

## 插件深链接声明（热插拔 `deepLinks`）

插件可在清单（`manifest.deepLinks` 或 `manifest.ui.deepLinks`，均为可选向后兼容字段）中声明自己接管的相对路径前缀，供各端（Android / Web / Desktop）在聊天消息中自动富文本渲染并完成 App 内跳转，无需在客户端硬编码插件 ID：

```json
{
  "id": "my-plugin",
  "deepLinks": [
    {
      "pathPrefix": "/plugins/my-plugin",
      "openMode": "workbench",
      "workbenchTabId": "my-plugin",
      "title": { "zh": "我的插件", "en": "My Plugin" },
      "icon": "monitor"
    }
  ]
}
```

- **字段说明**：
  - `pathPrefix`（必填）：插件声明的 Host 相对路径前缀（会自动去除末尾 `/`），**必须严格位于插件自身命名空间内**：`/plugins/<id>[/...]`、`/plugin-ui/<id>[/...]` 或 `/local/plugins/<id>/ui[/...]`，拒绝 `..`、`//`、反斜杠与查询串，防止插件劫持宿主或其他插件路由。
  - `openMode`（可选）：`'workbench'`（Web/桌面端打开工作台标签页，移动端打开应用内插件面板）或 `'panel'`（打开应用内插件 Web 面板/抽屉）。省略时若配置了 `workbenchTabId` 或插件包含匹配的工作台标签页则默认 `'workbench'`，否则 `'panel'`。
  - `workbenchTabId`（可选）：工作台标签页 ID。
  - `title` / `icon`（可选）：应用内面板标题（`{ zh, en }`）与图标提示，默认回退至插件名称与图标。
- **向后兼容推导**：未显式声明 `deepLinks` 的存量插件，Host 的 `GET /local/plugins/runtime` 会根据已启用插件的 `ui.workbenchTabs[].entryUrl`、`proxy.mount` 以及 `hasUi`（`/plugin-ui/<id>`）自动推导出 `deepLinks` 列表；若客户端连接尚未返回 `deepLinks` 字段的旧版 Host，客户端也会基于 `workbenchTabs` 与 `plugins` 自动推导。
- **热插拔与优雅降级**：
  - `GET /local/plugins/runtime` 仅下发**当前已启用插件**的 `deepLinks`。
  - 启用/安装插件后，聊天中的 `[标题](/plugins/<id>/...)`（保留子路径如 `/c/<id>` 与查询参数如 `?project=<id>`）会立即富文本化为可点击链接并在 App 内打开对应插件页，自动申请 `ui-ticket` 鉴权。
  - 停用/卸载插件后，客户端刷新插件运行时配置，对应链接立即优雅降级为不可点击的普通文本（不再显示原始 Markdown 语法，也不会触发失效跳转）。

## 编写自定义插件

每个插件包含清单文件与可选静态 UI 资源，通过插件市场、`POST /local/plugins/custom` 或管理端 `POST /admin/api/plugins/custom` 安装：

1. 定义 `id`、`apiVersion`（建议 `3`，兼容 `1`/`2`）、`name`（`zh`/`en`）、`description`、`version`、`category`、`permissions`、`hasUi` 与 `platforms`。
2. 暴露 `tools`（可含 `readOnlyHint` 与 `parameters` / `inputSchema`）、`slashCommands` 或 `ui.slots`。
3. 如提供界面，可随包携带静态前端资源，由 Host 统一代理与鉴权，并可选在 `deepLinks` 中声明支持的相对深链接前缀。

## 相关接口

- `GET /local/plugins` — 列出已安装插件及运行状态
- `GET /local/plugins/runtime` — 获取当前已启用插件的运行时槽位、工作台标签页、深链接规则（`deepLinks`）、斜杠命令与工具
- `GET /local/plugins/marketplace` — 搜索插件市场
- `POST /local/plugins/custom` — 从清单 JSON 安装自定义插件（管理端为 `POST /admin/api/plugins/custom`）
- `POST /local/plugins/ui-ticket` — 申请插件 WebUI 一次性票据
- `POST /local/plugins/marketplace/toggle` — 启用/禁用插件
- `PATCH /local/plugins/:id/config` — 更新插件配置
- `GET /local/plugins/:id/state` — 按 `scope=user|agent`（`agent` 需传 `agentId`）读取/列出插件隔离状态 `plugin_state`（需声明 `state:read` 或 `state:write`）
- `PUT /local/plugins/:id/state` / `PUT /local/plugins/:id/state/:key` — 写入插件隔离状态（单值上限 64 KiB，单用户单插件上限 500 key / 2 MiB，需声明 `state:write`）
- `DELETE /local/plugins/:id/state/:key` — 删除插件隔离状态（需声明 `state:write`）

## Phase 1C：声明式 `plugin_state` 与零代码 `agent-notes`

在保持 Host 进程零第三方 JS 的前提下，插件平台 v3 Phase 1C 新增：

- 隔离表 `plugin_state(plugin_id, owner_user_id, scope, agent_id, state_key, value_json, byte_size, updated_at_ms)`，卸载插件自动清理。
- 声明式 `tools[].handler` 与 `actions[].handler` 原语：`state.get`、`state.list`（默认 `readOnlyHint: true`）以及 `state.set`、`state.delete`、`state.append`、`state.remove_item`（强制 `readOnlyHint: false`，第三方插件默认走 `ask` 审批）。
- 权限 `state:read` / `state:write`（兼容对象格式 `permissions: { state: 'read' | 'write' | true }`），缺权限 fail-closed。
- 沙箱 iframe `postMessage` 桥接（`rokbot:plugin:request` / `rokbot:plugin:response`），第三方抽屉 iframe 使用 `sandbox="allow-scripts allow-forms"`（无 `allow-same-origin`），父窗口严格校验 `event.source` 并强制绑定 `pluginId`。
- 零代码参考示例：`plugins/agent-notes/`（`apiVersion: 3`，纯声明式清单 + 沙箱 UI）。

## Phase 2：事件投递、Webhook 路由与插件定时器

- **事件投递**：`POST /local/plugins/:id/events`（`{ event, agentId?, data? }`），严格校验 `manifest.events` 声明与 `agentId` 访问权限，投递至 `PluginTriggerEngine`。
- **入站 Webhook 显式绑定**：管理员在 `POST /admin/api/webhooks` 可绑定 `pluginId` 与可选 `pluginEvent`；触发时按 `manifest.events` 校验并路由到 `PluginTriggerEngine`。
- **插件定时器（`trigger_type='plugin'`）**：
  - 权限：`schedules:read` / `schedules:write`（或对象格式 `schedules: 'read' | 'write' | true`），每插件每用户上限 **50** 条活跃定时器。
  - REST 接口：`GET / POST /local/plugins/:id/schedules`、`DELETE /local/plugins/:id/schedules/:scheduleId`。
  - 声明式 Handler：`schedule.create`、`schedule.list`、`schedule.cancel`（`schedule.list` 默认 `readOnlyHint: true`，其余为 `false`）。
  - 兼容策略：常规 Routines 列表默认隐藏 `trigger_type='plugin'`，传入 `includePlugin=1` 可查看。
  - 零代码参考插件：`plugins/rokbot-schedule/rokbot-plugin.json`。

### Desktop `CuaRelay` 插件工具通道

- 桌面端在 `POST /local/computers/register` 时上报已加载插件的 `pluginTools`（持久化于 `registered_computers.plugin_tools_json`，每台设备最多 128 个工具）。
- Host 侧严格按设备归属用户暴露工具，默认非只读工具走 `ask` 审批（`readOnlyHint: true` 默认 `allow`）。
- Bot 调用时通过 `CuaRelay.dispatchPluginCommand()` 下发 `plugin_command`（即使桌面端关闭了 CUA 屏幕操控也可正常工作），经 `/local/computers/:id/cua/pending` 与 `/cua/result` 往返返回。
