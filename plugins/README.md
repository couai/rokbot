# RokBot Plugin Platform (`plugins/`)

[English](#english) | [中文说明](#中文说明)

---

## 中文说明

`plugins/` 是 RokBot 官方维护的独立插件系统根目录，包含第三方插件开发 SDK、开放插件市场索引与第三方源管理器，以及可直接安装运行的示例插件。

### 目录结构

- `plugins/sdk/manifest.schema.json` — `rokbot-plugin.json` 标准清单 JSON Schema (v1)。
- `plugins/sdk/index.mjs` — 对外公开 SDK（`definePlugin`、`defineTool`、`validatePluginManifest`、`namespaceToolName`）。
- `plugins/sdk/loader.mjs` — 桌面端插件安装、目录发现、ESM 动态加载与安全工具隔离器。
- `plugins/registry/index.json` — 官方内置与社区插件市场注册表索引。
- `plugins/registry/marketplace.mjs` — 插件搜索、分类过滤与第三方 HTTPS 插件源（SSRF 校验 + SHA-256 校验）管理器。
- `plugins/examples/hello-world/` — 完整第三方插件示例（包含 AI 工具、WebUI 页面与命令通道）。
- `plugins/examples/workspace-notes/` — 工程笔记第三方插件示例。

### 工具命名隔离规范

所有第三方插件注册的 AI 工具都会由 loader 自动隔离为 `plg_<plugin_id>_<tool_name>`（例如 `plg_hello_world_greet`），防止与系统内置工具冲突或越权。

### 开发并安装第三方插件

1. 创建目录并在其中放置 `rokbot-plugin.json` 与 `index.mjs`。
2. 导出 `{ setup(ctx) { ... } }`，返回 `{ tools, call, handleCommand }`。
3. 可通过以下方式发布或安装：
   - **开放第三方插件市场源**：托管一份符合 `plugins/registry/index.json` 格式的 HTTPS JSON，在 RokBot **设置 → 插件 → 插件市场 → 添加第三方源** 中填入 URL 即可搜到并一键安装。
   - **本地包安装 / HTTP API**：调用 `POST /local/plugins/marketplace/install` 或桌面端 `installPluginBundle`。

---

## English

`plugins/` is RokBot's dedicated directory for the plugin SDK, open third-party plugin marketplace registry, and starter examples.

- `sdk/index.mjs`: Public SDK helpers (`definePlugin`, `defineTool`, `validatePluginManifest`, `namespaceToolName`).
- `sdk/loader.mjs`: Installs, validates, discovers (`<profile>/plugins/*`), and isolates third-party plugins under the `plg_<id>_*` tool namespace.
- `registry/marketplace.mjs`: Searchable marketplace catalog supporting user-added HTTPS third-party registry feeds (`GET /local/plugins/marketplace`, `POST /local/plugins/marketplace/registries`, `POST /local/plugins/marketplace/install`, `POST /local/plugins/marketplace/uninstall`).
- `examples/`: Reference third-party plugins (`hello-world`, `workspace-notes`).
