# Система плагинов и руководство разработчика (русский)

В RokBot встроены движок плагинов и маркетплейс плагинов. Плагины расширяют возможности ботов (LLM-инструменты), добавляют UI-слоты и слэш-команды, передают события и могут иметь собственный веб-интерфейс.

> Это русская версия `docs/PLUGINS.md` (китайский оригинал), дополненная практическими заметками.

---

## 1. Как устроена система плагинов

Три слоя, всё внутри Host (`packages/host/src/plugins`):

| Слой | Что это | Где лежит |
| --- | --- | --- |
| **Встроенный каталог** | Манифесты, вкомпилированные в сборку Host (`BUILTIN_PLUGIN_CATALOG`) | `packages/host/src/plugins/catalog.ts` |
| **Установленные плагины** | Строки в SQLite (таблица `plugins`): JSON манифеста + конфиг + флаг включённости | база хоста |
| **Hot-plug пакеты** | Статические пакеты плагинов (манифест + `ui/`) из реестра | `<dataDir>/plugins/<id>/` |

Боты видят плагины как обычные инструменты:

- `ListPlugins` — список установленных плагинов (с `includeMarketplace: true` — и маркетплейс).
- `ManagePlugin` — `install` / `enable` / `disable` / `reload` / `uninstall` + опциональный патч `config`. Требуется роль admin.

Для HTTP-клиентов всё доступно под `/local/plugins/*` (см. [API](#8-http-api)).

### Важно: что hot-plug умеет, а что нет

- Установка, включение, выключение, удаление и настройка **манифестов** плагинов — горячие: применяются сразу, без перезагрузки страницы.
- Плагин, регистрирующий **серверные инструменты**, реально работает только после того, как процесс Host поднимется со сборкой, содержащей обработчик (JS сторонних плагинов Host не `import()`-ит). Если обработчика в работающей сборке Host нет, вызов инструмента завершится явной ошибкой `isError: true` с `code: "PLUGIN_TOOL_UNIMPLEMENTED"` (эхо-заглушка `{ ok: true, pluginId, toolName, agentId, args }` используется только при `ROKBOT_DEMO_LLM=1`). Необработанные действия возвращают `{ ok: false, code: "PLUGIN_ACTION_UNHANDLED" }`.
- Поэтому после добавления встроенного обработчика в исходники Host **перезапустите Host**. Сейчас это `rokbot restart` из терминала (или пункт «Restart Host» в TUI) — кнопки рестарта в интерфейсе пока нет (см. PR «Restart Host button on the admin Plugins page»).

---

## 2. Встроенные плагины

Актуальные встроенные плагины в `packages/host/src/plugins/catalog.ts`:

- **`agy-remote`** (Antigravity Remote) — проксирует локальную консоль Antigravity Desktop (`127.0.0.1:55999` по умолчанию или `ROKBOT_AGY_REMOTE_URL`), подставляет путь-монтирование, проксирует WebSocket и передаёт события завершения задач в уведомления RokBot.
- **`coding-workbench`** — удалённый Coding Workbench (Codex / Claude Code) через туннель RokBot.
- **`markdown-exporter`** — кнопка в шапке чата: экспорт диалога в Markdown.
- **`webhook-automator`** — инструмент `plugin_fire_webhook` с SSRF-защитой.

> Примечание: в прошлых версиях документа `agent-notes` ошибочно указывался как встроенный плагин. Декларативное хранилище `plugin_state` для плагинов без кода (включая пример `agent-notes`) запланировано в рамках Plugin Platform v3 ([#623](https://github.com/hongfaqiu/rokbot/issues/623) Phase 1C).

---

## 3. Из чего состоит плагин

1. **Манифест** — JSON (или объект в встроенном каталоге).
2. **Опциональный серверный код** — модуль с фабрикой:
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
   Серверный JS исполняется только для **встроенных** плагинов (и в desktop-хосте плагинов `desktop/src/main/plugin-sdk.ts`). Сторонние пакеты Host не `import()`-ит.
3. **Опциональные UI-ассеты** — статика в `ui/`, отдаётся хостом по `/plugin-ui/<id>/...` (или `/local/plugins/<id>/ui`), доступ — по одноразовому UI-тикету.
4. **Опциональные `ui.slots`, `ui.workbenchTabs`, `deepLinks`, `slashCommands`, `tools`** в манифесте.

---

## 4. Справочник по манифесту

Валидатор — `validatePluginManifest()` в `packages/host/src/plugins/types.ts` (согласован с `desktop/src/main/plugin-sdk.ts`).

| Поле | Обязательное | Примечание |
| --- | --- | --- |
| `id` | ✅ | `^[a-z0-9][a-z0-9_-]{1,63}$`; `cua-driver` зарезервирован |
| `apiVersion` | — | `1`, `2` или `3` (рекомендуется `3`) |
| `name` | ✅ | `{ "zh": "...", "en": "..." }` или просто строка (продублируется в оба поля) |
| `description` | — | тот же i18n-формат, ≤ 500 символов |
| `version` | — | по умолчанию `1.0.0` |
| `author` | — | по умолчанию `Custom Author` |
| `category` | — | одна из: `ui`, `productivity`, `development`, `automation`, `ai` |
| `icon` | — | имя иконки (`terminal`, `monitor`, `note`, `download`, `webhook`, …) |
| `permissions` | — | массив строк Host (напр. `tools:register`, `ui:slots`, `commands:slash`, `db:read`, `network:outbound`, `bot:wake`, `notifications`) **либо** объект Desktop (`{ botWake, notifications, network, filesystem, shell }`). Оба формата нормализуются эквивалентно. |
| `events` | — | имена событий плагина (для `plugin_platform_triggers`) |
| `promptInstructions` | — | доп. текст промпта для ботов, когда плагин включён |
| `tools` | — | массив `{ name, description, parameters (или inputSchema), readOnlyHint? }` (JSON Schema). Инструменты сторонних плагинов по умолчанию требуют подтверждения (`ask`), если не задано `readOnlyHint: true`. |
| `slashCommands` | — | `{ command, title, description, actionId?, insertText? }` |
| `configSchema` | — | массив `{ key, label, type, defaultValue, options?, placeholder? }` |
| `settingsSchema` | — | совместимый с Desktop псевдоним при отсутствии `configSchema` (массив полей или JSON Schema объект с `properties`) |
| `ui` | — | `{ slots, themeTokens, workbenchTabs, deepLinks, panelHtml }` |
| `deepLinks` | — | см. §5 |
| `proxy` | — | `{ mount, upstream, … }` — проксирование приложения через Host |
| `platforms` | — | `["darwin","win32","linux"]` |

### Пример: минимальный плагин только с манифестом (UI-слот)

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

Установка в админке: **Extensions & Tools → Plugins → «+ Import JSON»** (это `POST /local/plugins/custom`). Или программно:

```bash
curl -X POST "$HOST/local/plugins/custom" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"manifest": '"$(cat manifest.json)"'}'
```

(Либо через admin API с cookie и CSRF-заголовком: `POST $HOST/admin/api/plugins/custom`.)

…или от бота: `ManagePlugin { action: "install", pluginId: "custom-greeting" }`.

### Пример: манифест с инструментами

```json
{
  "id": "my-readonly-tool",
  "apiVersion": 3,
  "name": "My Read-Only Tool",
  "description": "Декларативная схема read-only инструмента.",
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

Чтобы серверные инструменты работали сегодня, добавьте обработчик в сборку Host:

- `packages/host/src/plugins/engine/<plugin>-tools.ts` — сам обработчик
- `packages/host/src/plugins/engine/tool-dispatch.ts` — ветка диспетчеризации
- `packages/host/src/plugins/engine.ts` — подцепление диспетчера
- `packages/host/src/plugins/catalog.ts` — манифест в `BUILTIN_PLUGIN_CATALOG`
- пересобрать `packages/host` (`tsc` + esbuild-бандл → `dist/cli.standalone.mjs`) и **перезапустить Host**

#### Грабли с языком (i18n)

`name` и `description` — это `I18nText`. Админка берёт `zh` первым независимо от языка интерфейса. Нужен только английский — пишите просто строку (`"name": "My Read-Only Tool"`): валидатор скопирует её в оба поля.

---

## 5. Deep links (`deepLinks`)

Плагин может объявить, какими относительными префиксами путей он владеет, чтобы клиенты (Android / Web / Desktop) превращали `[заголовок](/plugins/<id>/...)` в кликабельные ссылки и открывали страницу плагина без хардкода id плагина.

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

- `pathPrefix` (обязательно) — только внутри своего namespace: `/plugins/<id>[/...]`, `/plugin-ui/<id>[/...]` или `/local/plugins/<id>/ui[/...]`. `..`, `//`, обратные слэши и query-строки отклоняются.
- `openMode` — `"workbench"` (вкладка воркбенча в веб/десктопе, панель в приложении на мобильном) или `"panel"` (встроенная веб-панель/дровер). По умолчанию `"workbench"`, если задан `workbenchTabId` или есть соответствующая вкладка; иначе `"panel"`.
- `workbenchTabId` — id вкладки воркбенча.
- `title` / `icon` — заголовок/иконка панели; по умолчанию имя/иконка плагина.
- Обратная совместимость: для плагинов без явного `deepLinks` `GET /local/plugins/runtime` выводит их из `ui.workbenchTabs[].entryUrl`, `proxy.mount` и `hasUi` (`/plugin-ui/<id>`).
- `GET /local/plugins/runtime` отдаёт deep links только **включённых** плагинов. Отключённые/удалённые — ссылки деградируют в обычный текст.

---

## 6. Модель безопасности

- **Одноразовый UI-тикет** — перед открытием встроенного веб-UI клиент вызывает `POST /local/plugins/ui-ticket` и меняет краткоживущий тикет на HttpOnly cookie, ограниченную только этим плагином.
- **Проверка источника** — прокси переписывает заголовки безопасности и отклоняет небезопасные upstream-адреса вне LAN/loopback.
- **Проверка прав триггеров** — `PluginTriggerEngine` проверяет актуальное состояние включения и нормализованные права из `PluginEngine`: отключённые плагины не могут будить ботов или отправлять уведомления, а установленные сторонние плагины получают `permission_denied` без явных `bot:wake` / `notifications` (или `{ botWake: true }` / `{ notifications: true }`).
- **Персистентность переключателей** — состояние и конфиг хранятся в базе Host и меняются из маркетплейса в любой момент.
- **Проверка пакетов** — hot-plug пакеты: не более 40 файлов, ≤ 2 МБ суммарно, проверка SHA-256; абсолютные пути, `..`, обратные слэши и NUL-байты отклоняются. Файлы кладутся в `<dataDir>/plugins/<id>/`.
- **Никакого исполнения стороннего серверного кода** — Host никогда не `import()`-ит JS сторонних плагинов.
- **Удаление** уносит `<dataDir>/plugins/<id>/`.

---

## 7. Реестры плагинов (hot-plug маркетплейс)

- На каждый `GET /local/plugins/marketplace` Host читает список `plugin_registries` и тянет удалённые HTTPS-реестры (таймаут 8 с, кэш в памяти 60 с; падение одного источника не ломает остальные).
- Элемент реестра содержит `bundle` (инлайн) либо `bundleUrl` + `sha256`; проверенный пакет устанавливается в `<dataDir>/plugins/<id>/`.
- Статика: `GET /plugin-ui/:id/...` отдаёт только файлы под `<dataDir>/plugins/<id>/ui/` с безопасным резолвом путей.
- Добавить/удалить реестр: `POST /local/plugins/marketplace/registries` / `.../registries/remove`.

---

## 8. HTTP API

| Метод | Путь | Назначение |
| --- | --- | --- |
| `GET` | `/local/plugins` | Установленные плагины + состояние |
| `GET` | `/local/plugins/runtime` | Слоты, вкладки воркбенча, deep links, слэш-команды, инструменты **включённых** плагинов |
| `GET` | `/local/plugins/marketplace` | Маркетплейс (встроенные + реестры) |
| `POST` | `/local/plugins/marketplace/install` | Установить/обновить плагин маркетплейса `{ pluginId }` |
| `POST` | `/local/plugins/marketplace/toggle` | Включить/выключить `{ pluginId, enabled }` |
| `POST` | `/local/plugins/marketplace/uninstall` | Удалить `{ pluginId }` |
| `POST` | `/local/plugins/marketplace/reload` | Перечитать `rokbot-plugin.json` с диска (только манифест, **не** перезапуск Host) |
| `POST` | `/local/plugins/custom` | Создать кастомный плагин из манифеста (это делает «Import JSON»; admin route: `POST /admin/api/plugins/custom`) |
| `POST` | `/local/plugins/marketplace/registries` | Добавить/показать реестры |
| `POST` | `/local/plugins/marketplace/registries/remove` | Удалить реестр |
| `POST` | `/local/plugins/ui-ticket` | Одноразовый тикет для встроенного UI плагина |
| `PATCH` | `/local/plugins/:id/config` | Обновить конфиг плагина |

Также в admin API (роль admin + CSRF): `POST /admin/api/host/restart` (мягкий рестарт Host; см. соответствующий PR) и `POST /admin/api/updates/apply-host` (скачать и подменить облачный релиз, затем рестарт).

---

## 9. Чек-лист: пишем свой плагин

1. Выберите `id` (строчные, `[a-z0-9_-]`, 2–64) и напишите `rokbot-plugin.json` (рекомендуется `apiVersion: 3`).
2. Определитесь, что это за плагин:
   - **только манифест** (UI-слоты / слэш-команды / deep links) → Import JSON, всё, перезапуск не нужен;
   - **нужны серверные инструменты** → добавьте обработчик в исходники Host, пересоберите, перезапустите (декларативный `plugin_state` и worker SDK отслеживаются в #623).
3. Нужен UI? Положите статику в `ui/` и укажите `ui.entry: "ui/index.html"`.
4. Нужны настройки? Объявите `configSchema` (или `settingsSchema`), значения придут в `ctx.config`.
5. Добавьте тесты:
   - установка/переключение плагина, проверка прав и вызов инструментов (см. `packages/host/tests/plugins-platform.test.ts`, `plugin-v3-phase1b-manifest-permissions.test.ts`);
   - разметка админки, если добавили кнопку (`host-restart-button.test.ts`).
6. Перезапустите Host (§1), если добавили встроенный обработчик, и проверьте:
   - `ListPlugins` показывает плагин,
   - `GET /local/plugins/runtime` содержит его инструменты/слоты,
   - бот вызывает инструмент и получает реальные данные (а не `PLUGIN_TOOL_UNIMPLEMENTED`).

---

## 10. Частые вопросы (FAQ)

**Импортировал JSON плагина — плагин видно, но вызов инструментов возвращает `{"ok":false,"code":"PLUGIN_TOOL_UNIMPLEMENTED",...}` с `isError: true`.**

В работающей сборке Host нет серверного обработчика для этого инструмента (JS сторонних плагинов в Host не `import()`-ится). Пересоберите Host со встроенным обработчиком и перезапустите его (эхо-заглушка включается только при `ROKBOT_DEMO_LLM=1`).

**Применяет ли «Reload» в маркетплейсе новый код плагина?**

Нет. `reload` перечитывает манифест (`rokbot-plugin.json`) с диска. Код Host он не перезагружает.

**Есть ли кнопка «Restart Host»?**

Пока нет — только `rokbot restart` из терминала или пункт в TUI. См. PR «Restart Host button on the admin Plugins page».

**Почему имя плагина в админке по-китайски?**

`name` / `description` — i18n-объекты (`{ zh, en }`), админка берёт `zh` первым. Для одноязычного плагина используйте простую строку.

---

## Phase 1C (`#623` / `#579`): декларативный `plugin_state` и `agent-notes`

Без выполнения стороннего JS внутри процесса Host добавлены:
- изолированная таблица `plugin_state` (CRUD через `/local/plugins/:id/state`, права `state:read` / `state:write`, квоты 64 KiB / 500 ключей / 2 MiB на пару пользователь+плагин);
- декларативные обработчики `tools[].handler` и `actions[].handler` (`state.get`, `state.list`, `state.set`, `state.delete`, `state.append`, `state.remove_item`);
- `postMessage`-мост для sandboxed iframe (`sandbox="allow-scripts allow-forms"` без `allow-same-origin`);
- пример плагина без серверного JS: `plugins/agent-notes/`.

## Phase 2: события, маршрутизация webhook и расписания плагинов

- **Доставка событий**: `POST /local/plugins/:id/events` (`{ event, agentId?, data? }`) с проверкой `manifest.events` и прав доступа к `agentId`.
- **Явная привязка входящих webhook**: администратор может указать `pluginId` и `pluginEvent` в `POST /admin/api/webhooks` для маршрутизации в `PluginTriggerEngine`.
- **Расписания плагинов (`trigger_type='plugin'`)**:
  - Права: `schedules:read` / `schedules:write` (или `schedules: 'read' | 'write' | true`), лимит **50** активных расписаний на плагин и пользователя.
  - REST: `GET / POST /local/plugins/:id/schedules`, `DELETE /local/plugins/:id/schedules/:scheduleId`.
  - Декларативные обработчики: `schedule.create`, `schedule.list`, `schedule.cancel`.
  - По умолчанию скрыты из обычного списка Routines (доступны с `includePlugin=1`).
  - Пример без кода: `plugins/rokbot-schedule/rokbot-plugin.json`.

### Канал плагинов Desktop `CuaRelay`

- Десктоп регистрирует `pluginTools` при `POST /local/computers/register` (до 128 инструментов на устройство в `registered_computers.plugin_tools_json`).
- Host показывает инструменты только владельцу устройства и требует подтверждение (`ask`) для небезопасных операций (`readOnlyHint: true` разрешается по умолчанию).
- Вызовы доставляются через `plugin_command` по `/local/computers/:id/cua/pending` и `/cua/result` даже при выключенном CUA.
