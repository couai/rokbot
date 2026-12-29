# Plugin System & Developer Guide (English)

RokBot ships with a built-in plugin engine and plugin marketplace. Plugins can extend what Bots can do (LLM tools), add UI slots and slash commands, bridge live events, and embed their own web UI.

> This file is an English translation of `docs/PLUGINS.md` (Chinese), expanded with practical notes.

---

## 1. How the plugin system is put together

Three layers, all inside the Host (`packages/host/src/plugins`):

| Layer | What it is | Where it lives |
| --- | --- | --- |
| **Built-in catalog** | Manifests compiled into the Host bundle (`BUILTIN_PLUGIN_CATALOG`) | `packages/host/src/plugins/catalog.ts` |
| **Installed plugins** | Rows in SQLite (`plugins` table): manifest JSON + config + enabled flag | Host database |
| **Hot-plug bundles** | Static plugin packages (manifest + `ui/` assets) downloaded from a registry | `<dataDir>/plugins/<id>/` |

The Bot side sees plugins as ordinary tools:

- `ListPlugins` — list installed plugins (and, with `includeMarketplace: true`, browse the marketplace).
- `ManagePlugin` — `install` / `enable` / `disable` / `reload` / `uninstall`, optional `config` patch. Admin role required.

The Host exposes them over HTTP under `/local/plugins/*` (see [API reference](#8-http-api-reference)).

### Important: what hot-plug can and cannot do

- Installing, enabling, disabling, uninstalling and reconfiguring plugin **manifests** is hot — it takes effect immediately (the UI updates without a page reload).
- A plugin that registers **server-side tools** only really works once the Host process runs a build that contains the handler. If the tool has no handler in the running Host build, calling it returns a stub echo (`{ ok: true, pluginId, toolName, agentId, args }`) instead of doing anything.
- Therefore: after importing a plugin whose tools have server-side logic, **restart the Host**. Today that means `rokbot restart` from a terminal (or the TUI item "Restart Host") — there is no in-UI restart button yet (see PR "Restart Host button on the admin Plugins page").

---

## 2. Built-in plugins

- **`agy-remote`** (Antigravity Remote) — proxies the local Antigravity Desktop console (`127.0.0.1:55999` by default, or `ROKBOT_AGY_REMOTE_URL`), injects a path-mount shim, forwards WebSocket, and bridges task-completion events to RokBot notifications.
- **`coding-workbench`** — remote Coding Workbench (Codex / Claude Code) over the RokBot tunnel.
- **`markdown-exporter`** — adds a chat header button that exports the transcript as Markdown.
- **`webhook-automator`** — `plugin_fire_webhook` tool with SSRF protection.
- **`agent-notes`** — per-Bot private notes (`plugin_notes_add` / `list` / `search` / `get` / `update` / `delete`), stored in Host SQLite (`plugin_agent_notes` table).

---

## 3. Plugin anatomy

A plugin is:

1. **Manifest** — JSON (or TS object in the built-in catalog).
2. **Optional server-side code** — a module exporting a factory:
   ```js
   export default function createPlugin(ctx) {
     const defineTool = ctx?.sdk?.defineTool ?? ((spec) => spec);
     const tools = [defineTool({ name: 'status', description: '...', inputSchema: { type: 'object', properties: {} } })];
     return {
       tools,
       getTools: () => tools,
       async call(request) { /* ... */ },
       async handleCommand(command, args) { /* ... */ },
     };
   }
   ```
   Only **built-in** plugins (and the desktop plugin host) execute server-side JS. Third-party bundles are not `import()`-ed inside the Host.
3. **Optional UI assets** — static files under `ui/`, served by the Host under `/plugin-ui/<id>/...` (or `/local/plugins/<id>/ui`), guarded by a one-time UI ticket.
4. **Optional `ui.slots`, `ui.workbenchTabs`, `deepLinks`, `slashCommands`, `tools`** declared in the manifest.

---

## 4. Manifest reference

Validated by `validatePluginManifest()` in `packages/host/src/plugins/types.ts`.

| Field | Required | Notes |
| --- | --- | --- |
| `id` | ✅ | `^[a-z0-9][a-z0-9_-]{1,63}$`; `cua-driver` is reserved |
| `apiVersion` | — | `1` or `2` (use `2`) |
| `name` | ✅ | `{ "zh": "...", "en": "..." }` or a plain string (duplicated into both) |
| `description` | — | same i18n shape, ≤ 500 chars |
| `version` | — | default `1.0.0` |
| `author` | — | default `Custom Author` |
| `category` | — | one of `ui`, `productivity`, `development`, `automation`, `ai` |
| `icon` | — | icon name (`terminal`, `monitor`, `note`, `download`, `webhook`, …) |
| `permissions` | — | array of strings, e.g. `tools:register`, `ui:slots`, `commands:slash`, `db:read`, `network:outbound`, `bot:wake`, `notifications` |
| `events` | — | event names the plugin emits (for `plugin_platform_triggers`) |
| `promptInstructions` | — | extra prompt text injected for Bots when the plugin is enabled |
| `tools` | — | array of `{ name, description, parameters }` (JSON Schema) |
| `slashCommands` | — | `{ command, title, description, actionId?, insertText? }` |
| `configSchema` | — | array of `{ key, label, type, defaultValue, options?, placeholder? }` |
| `ui` | — | `{ slots, themeTokens, workbenchTabs, deepLinks, panelHtml }` |
| `deepLinks` | — | see §5 |
| `proxy` | — | `{ mount, upstream, … }` for proxying an upstream app through the Host |
| `platforms` | — | `["darwin","win32","linux"]` |

### Example: minimal manifest-only plugin (UI slot)

```json
{
  "id": "custom-greeting",
  "apiVersion": 2,
  "name": { "zh": "自定义欢迎扩展", "en": "Custom Greeting" },
  "description": { "zh": "在聊天顶部展示状态横幅", "en": "Adds a custom banner slot in chat" },
  "version": "1.0.0",
  "category": "ui",
  "ui": {
    "slots": [
      {
        "id": "greeting-badge",
        "slot": "chat.banner",
        "title": { "zh": "自定义扩展就绪", "en": "Custom Extension Ready" },
        "kind": "badge"
      }
    ]
  }
}
```

Install it in the admin UI: **Extensions & Tools → Plugins → "+ Import JSON"** (this calls `POST /local/plugins/custom`), or programmatically:

```bash
curl -X POST "$HOST/admin/api/plugins" -H 'Content-Type: application/json' -d @manifest.json
```

…or via a Bot: `ManagePlugin { action: "install", pluginId: "custom-greeting" }`.

### Example: manifest with tools (needs a Host handler)

```json
{
  "id": "agent-notes",
  "apiVersion": 2,
  "name": "Agent Notes",
  "description": "Private per-bot notes: add / list / search / get / update / delete.",
  "version": "1.0.0",
  "category": "productivity",
  "icon": "note",
  "permissions": ["tools:register", "db:read"],
  "promptInstructions": "When the user asks you to remember something, use plugin_notes_add / plugin_notes_list / plugin_notes_search …",
  "tools": [
    {
      "name": "plugin_notes_add",
      "description": "Save a new note for this bot.",
      "parameters": {
        "type": "object",
        "required": ["body"],
        "properties": {
          "title": { "type": "string" },
          "body": { "type": "string" },
          "tags": { "type": "array", "items": { "type": "string" } },
          "pinned": { "type": "boolean" }
        }
      }
    }
  ]
}
```

To make the tools actually work, the handler must exist in the Host build:

- `packages/host/src/plugins/engine/agent-notes-tools.ts` — the handler
- `packages/host/src/plugins/engine/tool-dispatch.ts` — `if (toolName.startsWith('plugin_notes_')) return host.executeAgentNotesTool(...)`
- `packages/host/src/plugins/engine.ts` — wire the dispatcher
- `packages/host/src/plugins/catalog.ts` — add the manifest to `BUILTIN_PLUGIN_CATALOG`
- rebuild `packages/host` (`tsc` + `esbuild` bundle → `dist/cli.standalone.mjs`) and **restart the Host**

#### Language / i18n gotcha

`name` and `description` are `I18nText`. The admin console renders the `zh` text first regardless of the interface language — if you only want English, use a plain string (`"name": "Agent Notes"`), the validator copies it into both `zh` and `en`.

---

## 5. Deep links (`deepLinks`)

A plugin may declare which relative path prefixes it owns, so clients (Android / Web / Desktop) can render `[title](/plugins/<id>/...)` links as clickable and open the plugin page without hard-coding plugin IDs.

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

- `pathPrefix` (required) — must stay inside the plugin's own namespace: `/plugins/<id>[/...]`, `/plugin-ui/<id>[/...]` or `/local/plugins/<id>/ui[/...]`. `..`, `//`, backslashes and query strings are rejected.
- `openMode` — `"workbench"` (open a workbench tab on web/desktop, in-app panel on mobile) or `"panel"` (in-app web panel/drawer). Default: `"workbench"` if `workbenchTabId` or a matching workbench tab exists, otherwise `"panel"`.
- `workbenchTabId` — workbench tab id.
- `title` / `icon` — panel title/icon; defaults to the plugin's name/icon.
- Backward compatibility: for plugins without an explicit `deepLinks` declaration, `GET /local/plugins/runtime` derives them from `ui.workbenchTabs[].entryUrl`, `proxy.mount` and `hasUi` (`/plugin-ui/<id>`).
- Only **enabled** plugins' deep links are sent by `GET /local/plugins/runtime`. Disabled/uninstalled plugins degrade gracefully to plain text.

---

## 6. Security model

- **One-time UI ticket** — before opening a plugin's embedded web UI the client calls `POST /local/plugins/ui-ticket` and exchanges the short-lived ticket for an HttpOnly session cookie scoped to that plugin.
- **Origin checks** — the proxy rewrites security headers as needed and rejects non-LAN/loopback insecure upstream addresses.
- **Persisted toggles** — enabled state and config live in the Host database and can be switched from the marketplace at any time.
- **Bundle validation** — hot-plug bundles: at most 40 files, ≤ 2 MB total, SHA-256 verified; absolute paths, `..`, backslashes and NUL bytes are rejected. Files go to `<dataDir>/plugins/<id>/`.
- **No server-side third-party execution** — the Host never dynamically `import()`s third-party plugin JS.
- **Uninstall** removes `<dataDir>/plugins/<id>/`.

---

## 7. Plugin registries (hot-plug marketplace)

- On every `GET /local/plugins/marketplace` the Host reads the `plugin_registries` setting and fetches remote HTTPS registries (8 s timeout, 60 s in-memory cache; one failing source doesn't break the others).
- A registry item carries `bundle` (inline) or `bundleUrl` + `sha256`; verified bundles are installed to `<dataDir>/plugins/<id>/`.
- Static assets: `GET /plugin-ui/:id/...` serves only files under `<dataDir>/plugins/<id>/ui/` with path-safe resolution.
- Add/remove a registry: `POST /local/plugins/marketplace/registries` / `.../registries/remove`.

---

## 8. HTTP API reference

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/local/plugins` | Installed plugins + runtime state |
| `GET` | `/local/plugins/runtime` | Slots, workbench tabs, deep links, slash commands, tools of **enabled** plugins |
| `GET` | `/local/plugins/marketplace` | Browse marketplace (built-in + registries) |
| `POST` | `/local/plugins/marketplace/install` | Install/upgrade a marketplace plugin `{ pluginId }` |
| `POST` | `/local/plugins/marketplace/toggle` | Enable/disable `{ pluginId, enabled }` |
| `POST` | `/local/plugins/marketplace/uninstall` | Uninstall `{ pluginId }` |
| `POST` | `/local/plugins/marketplace/reload` | Re-read `rokbot-plugin.json` from disk (manifest only, **not** a Host restart) |
| `POST` | `/local/plugins/custom` | Create a custom plugin from a manifest (what "Import JSON" does) |
| `POST` | `/local/plugins/marketplace/registries` | Add/list registries |
| `POST` | `/local/plugins/marketplace/registries/remove` | Remove a registry |
| `POST` | `/local/plugins/ui-ticket` | One-time UI ticket for an embedded plugin UI |
| `PATCH` | `/local/plugins/:id/config` | Update plugin config |

Also available on the admin API (`admin` role + CSRF): `POST /admin/api/host/restart` (graceful Host restart; see the corresponding PR) and `POST /admin/api/updates/apply-host` (download + swap the cloud release, then restart).

---

## 9. Writing your own plugin — checklist

1. Pick an `id` (lowercase, `[a-z0-9_-]`, 2–64 chars) and write `rokbot-plugin.json`.
2. Decide what the plugin is:
   - **manifest-only** (UI slots / slash commands / deep links) → Import JSON, done, no restart needed;
   - **needs server-side tools** → add a handler to the Host source, rebuild and restart.
3. UI? Put static files under `ui/` and point `ui.entry` at `ui/index.html`.
4. Config? Declare `configSchema`; values arrive in `ctx.config`.
5. Add tests:
   - plugin install / toggle / tool invocation (see `packages/host/tests/agent-notes-plugin.test.ts`, `plugins-platform.test.ts`);
   - admin UI markup if you add a button (`host-restart-button.test.ts`).
6. Restart the Host (see §1) and verify:
   - `ListPlugins` shows the plugin,
   - `GET /local/plugins/runtime` contains its tools/slots,
   - a Bot can call the tool and gets real data (not the `{ ok: true, pluginId, toolName, args }` stub).

---

## 10. FAQ

**I imported a plugin JSON and the plugin shows up, but its tools return something like `{"ok":true,"pluginId":"...","toolName":"...","args":{...}}`.**

That's the generic echo stub for a plugin tool without a Host-side handler. The running Host build doesn't contain the handler — rebuild the Host with the handler and restart it.

**Does "Reload" in the marketplace apply new plugin code?**

No — `reload` re-reads the manifest (`rokbot-plugin.json`) from disk. It doesn't reload Host JS.

**Is there a "Restart Host" button?**

Not yet — today only `rokbot restart` from a terminal or the TUI menu. See the "Restart Host button on the admin Plugins page" PR.

**Why does the plugin name show in Chinese in the admin console?**

`name` / `description` are i18n objects (`{ zh, en }`) and the admin UI picks `zh` first. Use a plain string for a single-language plugin.
