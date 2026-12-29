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
- Плагин, регистрирующий **серверные инструменты**, реально работает только после того, как процесс Host поднимется со сборкой, содержащей обработчик. Если обработчика в работающей сборке Host нет, вызов инструмента вернёт заглушку (`{ ok: true, pluginId, toolName, agentId, args }`), а не результат.
- Поэтому после импорта плагина с серверной логикой **перезапустите Host**. Сейчас это `rokbot restart` из терминала (или пункт «Restart Host» в TUI) — кнопки рестарта в интерфейсе пока нет (см. PR «Restart Host button on the admin Plugins page»).

---

## 2. Встроенные плагины

- **`agy-remote`** (Antigravity Remote) — проксирует локальную консоль Antigravity Desktop (`127.0.0.1:55999` по умолчанию или `ROKBOT_AGY_REMOTE_URL`), подставляет путь-монтирование, проксирует WebSocket и передаёт события завершения задач в уведомления RokBot.
- **`coding-workbench`** — удалённый Coding Workbench (Codex / Claude Code) через туннель RokBot.
- **`markdown-exporter`** — кнопка в шапке чата: экспорт диалога в Markdown.
- **`webhook-automator`** — инструмент `plugin_fire_webhook` с SSRF-защитой.
- **`agent-notes`** — приватные заметки каждого бота (`plugin_notes_add` / `list` / `search` / `get` / `update` / `delete`), хранятся в SQLite хоста (таблица `plugin_agent_notes`).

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
   Серверный JS исполняется только для **встроенных** плагинов (и в desktop-хосте плагинов). Сторонние пакеты Host не `import()`-ит.
3. **Опциональные UI-ассеты** — статика в `ui/`, отдаётся хостом по `/plugin-ui/<id>/...` (или `/local/plugins/<id>/ui`), доступ — по одноразовому UI-тикету.
4. **Опциональные `ui.slots`, `ui.workbenchTabs`, `deepLinks`, `slashCommands`, `tools`** в манифесте.

---

## 4. Справочник по манифесту

Валидатор — `validatePluginManifest()` в `packages/host/src/plugins/types.ts`.

| Поле | Обязательное | Примечание |
| --- | --- | --- |
| `id` | ✅ | `^[a-z0-9][a-z0-9_-]{1,63}$`; `cua-driver` зарезервирован |
| `apiVersion` | — | `1` или `2` (используйте `2`) |
| `name` | ✅ | `{ "zh": "...", "en": "..." }` или просто строка (продублируется в оба поля) |
| `description` | — | тот же i18n-формат, ≤ 500 символов |
| `version` | — | по умолчанию `1.0.0` |
| `author` | — | по умолчанию `Custom Author` |
| `category` | — | одна из: `ui`, `productivity`, `development`, `automation`, `ai` |
| `icon` | — | имя иконки (`terminal`, `monitor`, `note`, `download`, `webhook`, …) |
| `permissions` | — | массив строк, напр. `tools:register`, `ui:slots`, `commands:slash`, `db:read`, `network:outbound`, `bot:wake`, `notifications` |
| `events` | — | имена событий плагина (для `plugin_platform_triggers`) |
| `promptInstructions` | — | доп. текст промпта для ботов, когда плагин включён |
| `tools` | — | массив `{ name, description, parameters }` (JSON Schema) |
| `slashCommands` | — | `{ command, title, description, actionId?, insertText? }` |
| `configSchema` | — | массив `{ key, label, type, defaultValue, options?, placeholder? }` |
| `ui` | — | `{ slots, themeTokens, workbenchTabs, deepLinks, panelHtml }` |
| `deepLinks` | — | см. §5 |
| `proxy` | — | `{ mount, upstream, … }` — проксирование приложения через Host |
| `platforms` | — | `["darwin","win32","linux"]` |

### Пример: минимальный плагин только с манифестом (UI-слот)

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

Установка в админке: **Extensions & Tools → Plugins → «+ Import JSON»** (это `POST /local/plugins/custom`). Или программно:

```bash
curl -X POST "$HOST/admin/api/plugins" -H 'Content-Type: application/json' -d @manifest.json
```

…или от бота: `ManagePlugin { action: "install", pluginId: "custom-greeting" }`.

### Пример: манифест с инструментами (нужен обработчик в Host)

```json
{
  "id": "agent-notes",
  "apiVersion": 2,
  "name": "Agent Notes",
  "description": "Приватные заметки каждого бота: add / list / search / get / update / delete.",
  "version": "1.0.0",
  "category": "productivity",
  "icon": "note",
  "permissions": ["tools:register", "db:read"],
  "promptInstructions": "Когда пользователь просит что-то запомнить — используй plugin_notes_add / plugin_notes_list / plugin_notes_search …",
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

Чтобы инструменты реально работали, обработчик должен быть в сборке Host:

- `packages/host/src/plugins/engine/agent-notes-tools.ts` — сам обработчик
- `packages/host/src/plugins/engine/tool-dispatch.ts` — `if (toolName.startsWith('plugin_notes_')) return host.executeAgentNotesTool(...)`
- `packages/host/src/plugins/engine.ts` — подцепление диспетчера
- `packages/host/src/plugins/catalog.ts` — манифест в `BUILTIN_PLUGIN_CATALOG`
- пересобрать `packages/host` (`tsc` + esbuild-бандл → `dist/cli.standalone.mjs`) и **перезапустить Host**

#### Грабли с языком (i18n)

`name` и `description` — это `I18nText`. Админка берёт `zh` первым независимо от языка интерфейса. Нужен только английский — пишите просто строку (`"name": "Agent Notes"`): валидатор скопирует её в оба поля.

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
| `POST` | `/local/plugins/custom` | Создать кастомный плагин из манифеста (это делает «Import JSON») |
| `POST` | `/local/plugins/marketplace/registries` | Добавить/показать реестры |
| `POST` | `/local/plugins/marketplace/registries/remove` | Удалить реестр |
| `POST` | `/local/plugins/ui-ticket` | Одноразовый тикет для встроенного UI плагина |
| `PATCH` | `/local/plugins/:id/config` | Обновить конфиг плагина |

Также в admin API (роль admin + CSRF): `POST /admin/api/host/restart` (мягкий рестарт Host; см. соответствующий PR) и `POST /admin/api/updates/apply-host` (скачать и подменить облачный релиз, затем рестарт).

---

## 9. Чек-лист: пишем свой плагин

1. Выберите `id` (строчные, `[a-z0-9_-]`, 2–64) и напишите `rokbot-plugin.json`.
2. Определитесь, что это за плагин:
   - **только манифест** (UI-слоты / слэш-команды / deep links) → Import JSON, всё, перезапуск не нужен;
   - **нужны серверные инструменты** → добавьте обработчик в исходники Host, пересоберите, перезапустите.
3. Нужен UI? Положите статику в `ui/` и укажите `ui.entry: "ui/index.html"`.
4. Нужны настройки? Объявите `configSchema`, значения придут в `ctx.config`.
5. Добавьте тесты:
   - установка/переключение плагина, вызов инструментов (см. `packages/host/tests/agent-notes-plugin.test.ts`, `plugins-platform.test.ts`);
   - разметка админки, если добавили кнопку (`host-restart-button.test.ts`).
6. Перезапустите Host (§1) и проверьте:
   - `ListPlugins` показывает плагин,
   - `GET /local/plugins/runtime` содержит его инструменты/слоты,
   - бот вызывает инструмент и получает реальные данные (а не заглушку `{ ok: true, pluginId, toolName, args }`).

---

## 10. Частые вопросы (FAQ)

**Импортировал JSON плагина — плагин видно, но инструменты возвращают `{"ok":true,"pluginId":"...","toolName":"...","args":{...}}`.**

Это общая эхо-заглушка для инструментов плагина, у которого нет обработчика в Host. В работающей сборке Host обработчика нет — пересоберите Host с обработчиком и перезапустите.

**Применяет ли «Reload» в маркетплейсе новый код плагина?**

Нет. `reload` перечитывает манифест (`rokbot-plugin.json`) с диска. Код Host он не перезагружает.

**Есть ли кнопка «Restart Host»?**

Пока нет — только `rokbot restart` из терминала или пункт в TUI. См. PR «Restart Host button on the admin Plugins page».

**Почему имя плагина в админке по-китайски?**

`name` / `description` — i18n-объекты (`{ zh, en }`), админка берёт `zh` первым. Для одноязычного плагина используйте простую строку.
