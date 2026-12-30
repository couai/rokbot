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
- A plugin that registers **server-side tools** only really works once the Host process runs a build that contains the handler (third-party JS is never dynamically `import()`-ed inside the Host). If the tool has no handler in the running Host build, calling it fails explicitly with `isError: true` and `code: "PLUGIN_TOOL_UNIMPLEMENTED"` (the legacy `{ ok: true, pluginId, toolName, agentId, args }` echo stub only runs when `ROKBOT_DEMO_LLM=1`). Unhandled UI/slash actions return `{ ok: false, code: "PLUGIN_ACTION_UNHANDLED" }`.
- Therefore: after adding a built-in plugin handler to Host source, **restart the Host**. Today that means `rokbot restart` from a terminal (or the TUI item "Restart Host") — there is no in-UI restart button yet (see PR "Restart Host button on the admin Plugins page").

---

## 2. Built-in plugins

Real built-in plugins shipped in `packages/host/src/plugins/catalog.ts`:

- **`agy-remote`** (Antigravity Remote) — proxies the local Antigravity Desktop console (`127.0.0.1:55999` by default, or `ROKBOT_AGY_REMOTE_URL`), injects a path-mount shim, forwards WebSocket, and bridges task-completion events to RokBot notifications.
- **`coding-workbench`** — remote Coding Workbench (Codex / Claude Code) over the RokBot tunnel.
- **`markdown-exporter`** — adds a chat header button that exports the transcript as Markdown.
- **`webhook-automator`** — `plugin_fire_webhook` tool with SSRF protection.

> Note: earlier revisions of this guide erroneously listed `agent-notes` as a built-in plugin. It is not currently built in. Declarative `plugin_state` storage for zero-code plugins (including an `agent-notes` example) is planned under Plugin Platform v3 ([#623](https://github.com/hongfaqiu/rokbot/issues/623) Phase 1C).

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
   **Execution boundary:** only **built-in** plugins (and the Desktop plugin host in `desktop/src/main/plugin-sdk.ts`) execute server-side JS. Third-party bundles are never `import()`-ed inside the Host.
3. **Optional UI assets** — static files under `ui/`, served by the Host under `/plugin-ui/<id>/...` (or `/local/plugins/<id>/ui`), guarded by a one-time UI ticket.
4. **Optional `ui.slots`, `ui.workbenchTabs`, `deepLinks`, `slashCommands`, `tools`** declared in the manifest.

---

## 4. Manifest reference

Validated by `validatePluginManifest()` in `packages/host/src/plugins/types.ts` (and harmonized with `desktop/src/main/plugin-sdk.ts`).

| Field | Required | Notes |
| --- | --- | --- |
| `id` | ✅ | `^[a-z0-9][a-z0-9_-]{1,63}$`; `cua-driver` is reserved |
| `apiVersion` | — | `1`, `2`, or `3` (use `3` for new manifests; `1`/`2` remain supported) |
| `name` | ✅ | `{ "zh": "...", "en": "..." }` or a plain string (duplicated into both) |
| `description` | — | same i18n shape, ≤ 500 chars |
| `version` | — | default `1.0.0` |
| `author` | — | default `Custom Author` |
| `category` | — | one of `ui`, `productivity`, `development`, `automation`, `ai` |
| `icon` | — | icon name (`terminal`, `monitor`, `note`, `download`, `webhook`, …) |
| `permissions` | — | Host `string[]` scopes (e.g. `tools:register`, `ui:slots`, `commands:slash`, `db:read`, `network:outbound`, `bot:wake`, `notifications`) **or** Desktop object format (`{ botWake, notifications, network, filesystem, shell }`). Both normalize equivalently on Host and Desktop. |
| `events` | — | event names the plugin emits (for `plugin_platform_triggers`) |
| `promptInstructions` | — | extra prompt text injected for Bots when the plugin is enabled |
| `tools` | — | array of `{ name, description, parameters (or inputSchema), readOnlyHint? }` (JSON Schema). Third-party tools default to approval (`ask`) unless `readOnlyHint: true`. |
| `slashCommands` | — | `{ command, title, description, actionId?, insertText? }` |
| `configSchema` | — | array of `{ key, label, type, defaultValue, options?, placeholder? }` |
| `settingsSchema` | — | Desktop-compatible alias accepted when `configSchema` is omitted (array of config fields or JSON Schema object with `properties`) |
| `ui` | — | `{ slots, themeTokens, workbenchTabs, deepLinks, panelHtml }` |
| `deepLinks` | — | see §5 |
| `proxy` | — | `{ mount, upstream, … }` for proxying an upstream app through the Host |
| `platforms` | — | `["darwin","win32","linux"]` |

### Example: minimal manifest-only plugin (UI slot)

```json
{
  "id": "custom-greeting",
  "apiVersion": 3,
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
curl -X POST "$HOST/local/plugins/custom" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"manifest": '"$(cat manifest.json)"'}'
```

(Or via the admin route with admin cookie + CSRF header: `POST $HOST/admin/api/plugins/custom`.)

…or via a Bot: `ManagePlugin { action: "install", pluginId: "custom-greeting" }`.

### Example: manifest with tools (needs a Host handler or future v3 declarative/worker runtime)

```json
{
  "id": "my-readonly-tool",
  "apiVersion": 3,
  "name": "My Read-Only Tool",
  "description": "Declares a read-only tool schema.",
  "version": "1.0.0",
  "category": "productivity",
  "icon": "note",
  "permissions": ["tools:register"],
  "tools": [
    {
      "name": "plugin_my_lookup",
      "description": "Look up a record.",
      "readOnlyHint": true,
      "parameters": {
        "type": "object",
        "required": ["query"],
        "properties": {
          "query": { "type": "string" }
        }
      }
    }
  ]
}
```

To make custom server-side tools execute today, add a handler to the built-in Host source:

- `packages/host/src/plugins/engine/<plugin>-tools.ts` — the handler
- `packages/host/src/plugins/engine/tool-dispatch.ts` — dispatch branch
- `packages/host/src/plugins/engine.ts` — wire the dispatcher
- `packages/host/src/plugins/catalog.ts` — add the manifest to `BUILTIN_PLUGIN_CATALOG`
- rebuild `packages/host` (`tsc` + `esbuild` bundle → `dist/cli.standalone.mjs`) and **restart the Host**

#### Language / i18n gotcha

`name` and `description` are `I18nText`. The admin console renders the `zh` text first regardless of the interface language — if you only want English, use a plain string (`"name": "My Read-Only Tool"`), the validator copies it into both `zh` and `en`.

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
- **Trigger permission enforcement** — `PluginTriggerEngine` checks live installed state and normalized permissions from `PluginEngine`: disabled plugins cannot wake Bots or send notifications, and installed third-party plugins fail closed (`permission_denied`) unless they explicitly declare `bot:wake` / `notifications` (or `{ botWake: true }` / `{ notifications: true }`).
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
| `POST` | `/local/plugins/custom` | Create a custom plugin from a manifest (what "Import JSON" does; admin route: `POST /admin/api/plugins/custom`) |
| `POST` | `/local/plugins/marketplace/registries` | Add/list registries |
| `POST` | `/local/plugins/marketplace/registries/remove` | Remove a registry |
| `POST` | `/local/plugins/ui-ticket` | One-time UI ticket for an embedded plugin UI |
| `PATCH` | `/local/plugins/:id/config` | Update plugin config |
| `GET` | `/local/plugins/:id/state` | Read/list isolated `plugin_state` (`?scope=user\|agent&agentId=...&key=...&prefix=...`; requires `state:read`/`state:write`) |
| `PUT` | `/local/plugins/:id/state` / `/:key` | Write isolated `plugin_state` (64 KiB/value, 500 keys & 2 MiB/user/plugin; requires `state:write`) |
| `DELETE` | `/local/plugins/:id/state/:key` | Delete isolated `plugin_state` (requires `state:write`) |

> **Phase 1C update (#623 / #579):** Isolated `plugin_state`, declarative `state.*` tool/action handlers (`state.get`, `state.list`, `state.set`, `state.delete`, `state.append`, `state.remove_item`), `postMessage` sandboxed iframe bridge (`sandbox="allow-scripts allow-forms"` without `allow-same-origin`), disabled-plugin disk UI 404 guards, and the zero-code `plugins/agent-notes/` example plugin are now available with zero third-party JS executed inside the Host process.

Also available on the admin API (`admin` role + CSRF): `POST /admin/api/host/restart` (graceful Host restart; see the corresponding PR) and `POST /admin/api/updates/apply-host` (download + swap the cloud release, then restart).

---

## 9. Writing your own plugin — checklist

1. Pick an `id` (lowercase, `[a-z0-9_-]`, 2–64 chars) and write `rokbot-plugin.json` (`apiVersion: 3` recommended).
2. Decide what the plugin is:
   - **manifest-only** (UI slots / slash commands / deep links) → Import JSON, done, no restart needed;
   - **needs server-side tools** → add a handler to the Host source, rebuild and restart (zero-code declarative `plugin_state` + worker SDK are tracked in #623).
3. UI? Put static files under `ui/` and point `ui.entry` at `ui/index.html`.
4. Config? Declare `configSchema` (or Desktop-style `settingsSchema`); values arrive in `ctx.config`.
5. Add tests:
   - plugin install / toggle / permission enforcement / tool invocation (see `packages/host/tests/plugins-platform.test.ts`, `plugin-v3-phase1b-manifest-permissions.test.ts`);
   - admin UI markup if you add a button (`host-restart-button.test.ts`).
6. Restart the Host (see §1) if you added a built-in Host handler, and verify:
   - `ListPlugins` shows the plugin,
   - `GET /local/plugins/runtime` contains its tools/slots,
   - a Bot can call the tool and gets real data (not `PLUGIN_TOOL_UNIMPLEMENTED`).

---

## 10. FAQ

**I imported a plugin JSON and the plugin shows up, but calling its tools returns `{"ok":false,"code":"PLUGIN_TOOL_UNIMPLEMENTED",...}` with `isError: true`.**

That means the running Host build has no server-side handler for that tool (third-party JS is not dynamically `import()`-ed in the Host). Rebuild the Host with a built-in handler and restart it, or wait for the declarative/worker runtimes tracked in #623. (In demo mode `ROKBOT_DEMO_LLM=1`, an echo stub is returned instead.)

**Does "Reload" in the marketplace apply new plugin code?**

No — `reload` re-reads the manifest (`rokbot-plugin.json`) from disk. It doesn't reload Host JS.

**Is there a "Restart Host" button?**

Not yet — today only `rokbot restart` from a terminal or the TUI menu. See the "Restart Host button on the admin Plugins page" PR.

**Why does the plugin name show in Chinese in the admin console?**

`name` / `description` are i18n objects (`{ zh, en }`) and the admin UI picks `zh` first. Use a plain string for a single-language plugin.

## Phase 2: Events, Webhook Routing & Plugin Schedules

- **Event delivery**: `POST /local/plugins/:id/events` (`{ event, agentId?, data? }`), strictly validated against `manifest.events` and `agentId` access control, routed into `PluginTriggerEngine`.
- **Explicit inbound webhook binding**: admins can bind `pluginId` and optional `pluginEvent` via `POST /admin/api/webhooks`; inbound deliveries validate declared events before dispatching to `PluginTriggerEngine`.
- **Plugin schedules (`trigger_type='plugin'`)**:
  - Permissions: `schedules:read` / `schedules:write` (or object shorthand `schedules: 'read' | 'write' | true`), capped at **50** active schedules per plugin per user.
  - REST routes: `GET / POST /local/plugins/:id/schedules`, `DELETE /local/plugins/:id/schedules/:scheduleId`.
  - Declarative handlers: `schedule.create`, `schedule.list`, `schedule.cancel` (`schedule.list` defaults to `readOnlyHint: true`; write ops force `false`).
  - Compatibility: `trigger_type='plugin'` rows are hidden from default Routines lists unless `includePlugin=1` is passed.
  - Zero-code example: `plugins/rokbot-schedule/rokbot-plugin.json`.

### Desktop `CuaRelay` Plugin Tool Channel

- Desktop clients report loaded `pluginTools` on `POST /local/computers/register` (persisted in `registered_computers.plugin_tools_json`, capped at 128 tools per computer).
- Host exposes desktop plugin tools strictly to their owning user, defaulting non-read-only tools to `ask` approval (`readOnlyHint: true` defaults to `allow`).
- Tool calls dispatch `plugin_command` via `CuaRelay.dispatchPluginCommand()` over `/local/computers/:id/cua/pending` and `/cua/result` (works even while CUA screen control is disabled).
