# 从旧版 RokBot Host 迁移指南 (Migration)

本指南说明如何将旧版 RokBot Host（包括旧版 Docker `rokbot-live-host-1`、独立数据目录、`backup.py` 备份包或在线运行中的旧实例）完整、安全、零停机地迁移到新版自研 `@rokbot/host`（支持 `local` / `host` / `remote` / `none` 四种模式）。

> **核心原则**：先在**独立端口（默认 `18990`）并行部署并完成数据同步与验收**，确认无误后再停止旧版容器并切换公网隧道 / Tailcat / FRP 入口；旧版 Docker 卷保留冷备，随时可秒级回滚。

---

## 1. 迁移方式选择

| 方式 | 入口 | 适用场景 | 优势 | 限制 |
| :--- | :--- | :--- | :--- | :--- |
| **CLI 离线快照迁移（推荐）** | `rokbot-host migrate-legacy --from <dir>` | 大型生产实例（> 500 MB）、Docker → 宿主机、零停机并行验收 | 无上传大小限制；支持 `--dry-run`、保留主管理员原密码、导入活跃设备、改写 `host.docker.internal`、导入完整历史用量 | 需在服务端终端执行 |
| **管理后台 — 服务端本地路径** | `/admin/` → 备份与诊断 → 旧版迁移 → 离线备份包 / 目录 | 已在服务器准备好快照目录，偏好可视化勾选模块 | 无浏览器 512 MiB 上传上限；支持预览与模块筛选、补填 API Key | 不提供「保留主管理员原密码」（防误锁当前后台会话） |
| **管理后台 — 在线一键迁移 / 上传归档** | `/admin/` → 备份与诊断 → 旧版迁移 | 小型实例（≤ 500 MB）或跨机器快速迁移 | 免命令行操作；旧版支持 `/admin/api/migrate/host-export` 时可一并拉取 API Key | 单次上传上限 512 MiB；旧版未升级导出接口时需手动补填脱敏 API Key |

---

## 2. 全量可迁移数据清单

新版 `migrate-legacy`（及对应目录解析器）覆盖以下 18 类数据与自动兼容处理：

| 类别 | 旧版来源 | 新版目标与处理规则 |
| :--- | :--- | :--- |
| 模型路由与 API Key | `model.env`（`ROKBOT_MODEL_ROUTING` / `OPENAI_*`） | 写入 SQLite `model_config`（保留全部 Provider、Profile、`botRoutes`、`scenarioRoutes`、API Key） |
| Docker 内网地址兼容 | `model.env` / `voice.json` / `speech.json` / `media.json` / `web-services.json` | 开启 `--rewrite-docker-host` 时，自动将 `http(s)://host.docker.internal:*` 改写为 `http(s)://127.0.0.1:*`（宿主机模式必填） |
| 外部服务配置 | `voice.json`、`speech.json`、`media.json`、`web-services.json` | 以 `0600` 权限复制到新版 `<dataDir>/` |
| 多用户账号与头像 | `auth.json`、`user-profile.json`、`tenants/<uid>/profile.json` | 保留非主用户 `scrypt` 密码哈希与昵称/头像；加 `--preserve-primary-password` 时一并保留主管理员原密码 |
| 活跃已配对设备 | `auth.json` 中的未吊销 `devices[]` | 加 `--include-devices` 时导入 `token_hash`，客户端切换地址后可免重新配对 |
| Bot / 群聊与多租户归属 | `runtime/host-data/agents/*`、`group.json`、`tenants.json`、`tenants/bot-owners.json` | 两阶段插入群聊成员避免外键错误；按 `ownerId` 还原真实归属并保留真实历史 `last_activity_at_ms` |
| 对话记录 | `agents/<id>/store.db` (`transcript_entries`) | 事务批量导入；纯文本 `send-message` 展平为 `message`，**非文本子类型**（`attachment`、`widget`、`secret-request`、`local-tool-permission`、`user-form` 等）完整保留原结构 |
| 附件与生成资产 | `agents/<id>/attachments/*`、`agents/<id>/assets/*`、`avatar.*` | **实文件拷贝**（禁止符号链接 / 硬链接），自动按新路径重写消息里的旧容器路径（含 `file://` 与 `/data/runtime/host-data` 前缀） |
| 定时与 Webhook 任务 | `automations/*.json` 与嵌套 `automations/<slug>/automation.json` | 支持 `cron`、`webhook`、`manual`；自动将 `@every <n>m` / `@every <n>h` / `@hourly` / `@daily` 转为标准 5 段 Cron；**默认全部置为暂停（`enabled = 0`）** |
| 交互式画布（Canvas） | `canvases/<id>/`（`meta.json`、`source.canvas.tsx` / `source.tsx`、`bundle.js`） | 保留 TSX 源码并尝试用 `esbuild` 编译；若旧版源码导入 `"cursor/canvas"` 编译失败，自动用预编译 `bundle.js` 生成可渲染沙箱 HTML 兜底 |
| 技能与工作流 | `skill-catalog.json`、`managed-skills/skills/*/SKILL.md`、`workflows/*/SKILL.md` | 统一写入 `skills` 表并标注来源 |
| 连接器与凭据 | `connectors/catalog.json` + `connectors/encryption.key` | 使用旧版 `encryption.key` 解密 AES-256-GCM 凭据后写入新版连接器存储 |
| 长期记忆 | `USER.md`、`user-memory/`、`MEMORY.md`、`memory/profile.md` + `log/*.md` | 写入 `user_memory` / `agent_memory` |
| 追踪任务与语音通话 | `agents/<id>/tracked-tasks.json`、`voice-calls/*.json` | 写入 `agent_tasks`、`voice_calls` |
| 联想习惯与系统设置 | `suggestions-habits.json`、`host-data/settings.json`、`harness-settings.json` | 写入 `suggestion_habits` 及 `pinnedAgentIds`、`sidebarSections`（自动跳过空 `__agents__`）、`userTimeZone`、`localToolPermission` |
| 历史 Token 用量 | `usage/*.jsonl` | 加 `--include-usage` 时事务批量导入（上限 300,000 条），保留原始 `id`、`created_at_ms`、`ttft_ms`、`generation_ms` 并幂等去重 |

**可选原样拷贝的补充文件/目录**（不在 SQLite 表内，迁移脚本完成后直接 `cp -R` 即可）：
- `notes/` → `<dataDir>/notes/`
- `media-results/` → `<dataDir>/media-results/`
- `voice-call-audio/` → `<dataDir>/voice-call-audio/`
- `usage-prices.json` → `<dataDir>/usage-prices.json`

---

## 3. 推荐实战：零停机并行迁移（旧版 Docker → 新版宿主机）

以下步骤以旧版容器 `rokbot-live-host-1`、新版数据目录 `/path/to/rokbot-host/data`、并行端口 `18990` 为例。

### Step 1：只读快照旧版容器数据（不停旧版）

务必排除大体积非业务缓存（`tool-execution-journal` 可能高达 10 GB+，`conversation-blobs.db*` 可能数 GB）：

```bash
SNAP_ROOT=/path/to/rokbot-host/.legacy-snapshot
mkdir -p "$SNAP_ROOT" && chmod 700 "$SNAP_ROOT"

docker exec rokbot-live-host-1 tar -cf - \
  --exclude="data/backups" \
  --exclude="data/updates" \
  --exclude="data/context-snapshots" \
  --exclude="data/web-client" \
  --exclude="data/sharing-imports" \
  --exclude="data/runtime/node_modules" \
  --exclude="data/runtime/reliable-core" \
  --exclude="data/runtime/recovered-core" \
  --exclude="data/runtime/recovered-worker" \
  --exclude="data/runtime/officekit*" \
  --exclude="data/runtime/box-*" \
  --exclude="data/runtime/extensions" \
  --exclude="data/runtime/agent-isolation" \
  --exclude="data/runtime/host-library*" \
  --exclude="data/runtime/sand-eval-library*" \
  --exclude="data/runtime/blob-worker-library*" \
  --exclude="data/runtime/host-data/tool-execution-journal" \
  --exclude="data/runtime/host-data/search-index.db*" \
  --exclude="data/runtime/host-data/agents/*/conversation-blobs.db*" \
  --exclude="data/runtime/host-data/agents/*/audit.jsonl" \
  --exclude="data/runtime/host-data/tenants/*/box-workspace" \
  --exclude="data/*.bak-*" \
  -C / data | tar -xf - -C "$SNAP_ROOT/" || [ $? -eq 1 ]
```

> **提示**：热备运行中的容器时，GNU `tar` 若提示 `file changed as we read it` 会返回退出码 `1`，属正常警告而非失败。导出后建议立即对所有旧版 `store.db` 执行一致性校验：

```bash
node -e '
const fs = require("fs"), path = require("path");
const Database = require("/path/to/rokbot-host/host/node_modules/better-sqlite3");
const agRoot = "/path/to/rokbot-host/.legacy-snapshot/data/runtime/host-data/agents";
let ok = 0, bad = [];
for (const a of fs.readdirSync(agRoot).sort()) {
  const p = path.join(agRoot, a, "store.db");
  if (!fs.existsSync(p)) continue;
  try {
    const db = new Database(p);
    const res = db.pragma("quick_check");
    db.close();
    if (res.length === 1 && res[0].quick_check === "ok") ok++;
    else bad.push({ agent: a, res });
  } catch (e) { bad.push({ agent: a, err: e.message }); }
}
console.log({ ok, badCount: bad.length, bad });
'
```

若有极个别库校验异常，单独对该 Bot 重新拷贝其 `store.db`（及 `-wal`/`-shm`）后再继续。

### Step 2：预检与全量迁移（CLI）

> **Node.js 版本建议**：使用 **Node 22 或 24 LTS** 运行与安装依赖（`npm install --omit=dev --no-audit --no-fund`），尽量避开前沿奇数版本以防 `better-sqlite3` 原生模块 ABI 冲突。

```bash
CLI=/path/to/rokbot-host/host/dist/cli.standalone.mjs
SNAP=/path/to/rokbot-host/.legacy-snapshot/data
DATA=/path/to/rokbot-host/data

# 1) 先预检（不写库），核对数量及 missingApiKeyProviders 是否为空
ROKBOT_DEMO_LLM=0 node "$CLI" migrate-legacy \
  --from "$SNAP" --data "$DATA" --include-usage --dry-run

# 2) 执行全量迁移（定时任务默认暂停，防与旧版双跑）
ROKBOT_DEMO_LLM=0 node "$CLI" migrate-legacy \
  --from "$SNAP" \
  --data "$DATA" \
  --conflict overwrite \
  --include-usage \
  --preserve-primary-password \
  --include-devices \
  --rewrite-docker-host

# 3) 可选：拷贝补充原始目录与价格表
for d in notes media-results voice-call-audio; do
  [ -d "$SNAP/$d" ] && rm -rf "$DATA/$d" && cp -R "$SNAP/$d" "$DATA/$d"
done
[ -f "$SNAP/usage-prices.json" ] && cp "$SNAP/usage-prices.json" "$DATA/usage-prices.json" && chmod 600 "$DATA/usage-prices.json"
```

如需在正式切换前补同步最新增量消息，重新导出快照后使用 `--conflict merge` 再次运行即可（消息、附件、用量、任务、语音通话均已按 ID/SHA-256 幂等去重）。

### Step 3：配置执行模式并并行启动（默认 `18990`）

```bash
# 按需选择 full-fs 与 gui（默认建议先关闭，确认安全后再开）
node "$CLI" config box \
  --data "$DATA" \
  --mode host \
  --workspace /path/to/rokbot-host/workspace \
  --full-fs off \
  --gui off \
  --doctor
```

**守护进程避坑提示**：
- **macOS `launchd` 外接盘限制**：如果数据目录放在外接盘（例如 `/Volumes/ORICO/rokbot-host/data`），LaunchAgent 的 `ProgramArguments` 启动脚本（`run-host.sh`）、`.env`、`WorkingDirectory` 与 `StandardOutPath`/`StandardErrorPath` 日志路径**必须放在内置系统盘 `~/` 下**（例如 `~/rokbot-host-v2/`），否则 macOS `launchd` 会报 `EX_CONFIG (78)` 拒绝启动。
- **并行验收隔离**：
  - 新实例监听 `18990`，旧版继续监听 `18080`。
  - 并行期间**不要**给新实例设置 `ROKBOT_TAILCAT_EXTERNAL_DIR` 指向旧版 Tailcat 目录。
  - **不要**在旧版仍在运行时批量开启新版定时任务（避免重复触发）。
- **环境变量参考**：
  ```bash
  ROKBOT_DEMO_LLM=0
  ROKBOT_SUPERVISED=1
  TZ=Asia/Shanghai
  ```

### Step 4：端到端验收核对清单

- [ ] 健康检查：`curl -sf http://127.0.0.1:18990/health` 返回 `"ok":true`
- [ ] Web 与后台：打开 `http://<主机IP>:18990/web/` 与 `/admin/`，用原管理员账号登录
- [ ] 宿主机 Box 体检：`POST /admin/api/box/doctor` 返回 `"ok":true`（`mode: "host"`）
- [ ] SQLite 完整性：`node "$CLI" doctor --data "$DATA" --json` 确认 `sqlite.ok: true`、`model.mode: "real"`
- [ ] 抽查数据：
  - Bot 列表、群聊成员、侧栏置顶与分组、头像均正常
  - 历史图片/音频附件可预览（抽查一条 `send-message` 附件路径真实存在于新版 `data/agents/...`）
  - 所有导入的定时/Webhook 任务均处于暂停状态（`enabled = 0`）
  - 20+ Canvas 可正常打开渲染
  - `model_config` 与 `media.json` 中已无 `host.docker.internal` 残留
- [ ] 旧版 `18080` 容器与 Tailcat 仍健康运行

验收通过后，删除临时快照释放磁盘空间：

```bash
rm -rf /path/to/rokbot-host/.legacy-snapshot
```

### Step 5：平滑切换线上入口与回滚

1. 切换前再做一次增量快照 + `migrate-legacy --conflict merge`（可选）。
2. 停止旧版容器与旧版 watchdog（例如 `docker stop rokbot-live-host-1`）。
3. 将反向代理 / FRP / Cloudflare Tunnel / `dev.rokbot.tailcat` 的目标端口从 `18080` 切到新版端口（或将新版端口改回 `18080` 并重启）。
4. 若使用外部 Tailcat，在新版启动配置中补上 `ROKBOT_TAILCAT_EXTERNAL_DIR=/path/to/tailcat/public`。
5. 在客户端按需逐个恢复启用需要运行的定时 / Webhook 任务。
6. **保留旧版 Docker 数据卷冷备数天**；若需回滚，停止新版服务并重新 `docker start rokbot-live-host-1`、恢复隧道目标端口即可。

---

## 4. 管理后台可视化迁移

对于小型实例（≤ 500 MB），可直接打开 `http://<新Host>:18990/admin/` → **备份与诊断** → **旧版迁移**：

- **在线一键迁移**：填写旧版 Host URL 与管理员账号密码，可先点「连接并预览」检查模型 API Key 状态。若旧版未升级 `/admin/api/migrate/host-export`，会自动回退到兼容模式，并在预览界面列出需要手动补填的 API Key。
- **离线备份包 / 目录**：
  - 上传文件支持 `.tgz` / `.tar.gz` / `.tar` / `.zip` / `.json`，单次上传上限 **512 MiB**。
  - 超过 512 MiB 时，在「服务端本地路径」输入框填写服务器上已解包的数据目录或归档绝对路径。
  - 可按需勾选「导入历史用量」「保留活跃已配对设备」「将 `host.docker.internal` 改写为 `127.0.0.1`」。
- **冲突策略**：
  - `merge`（默认推荐）：保留现有数据，仅补充缺失记录并按 ID/SHA-256 去重。
  - `overwrite`：用迁移源覆盖同 ID 的 Bot / 配置 / Canvas。
  - `skip`：跳过所有已存在的记录。

---

## 5. 常见问题与排障 (FAQ)

- **为什么导入后所有定时任务都是暂停状态？**
  防止新旧两套 Host 并行期间对同一个 Webhook / 任务造成双跑。默认暂停；仅在确定停用旧版时才加 `--activate-automations`。
- **为什么附件不能用软链接或硬链接直接挂旧目录？**
  新版 `AttachmentService` 出于安全隔离策略会显式拒绝符号链接与硬链接（`nlink > 1`），因此必须使用实文件拷贝。
- **为什么 `launchd` 启动新版 Host 一直报 `last exit code = 78: EX_CONFIG`？**
  当 `WorkingDirectory`、`ProgramArguments` 脚本或日志路径位于 macOS 外接盘（`/Volumes/...`）时，`launchd` 会拒绝拉起。请把 `run-host.sh`、`.env`、`logs/` 放到 `~/` 下，数据目录 `--data` 仍可安全保留在外接盘。
- **重复执行 `migrate-legacy` 会产生重复消息或重复用量吗？**
  不会。消息按 `id`、附件按 `(agent_id, file_name, sha256)`、用量按原始 `id`（`INSERT OR IGNORE`）、任务按 `id` 去重，可安全重复运行 `--conflict merge`。
- **旧版 Canvas 导入后能看但编辑源码报错 `Could not resolve "cursor/canvas"`？**
  旧版预编译 `bundle.js` 已自动包装为可渲染 HTML 兜底，不影响浏览与分享；如需在新版编辑器中重新编译源码，可将源码顶部的 `from "cursor/canvas"` 迁移到新版组件或等待编译器别名兼容。
- **日志里打印 `Account sign-in ready for @<副管理员>` 是不是主管理员丢失了？**
  不是。仅是 `getFirstAdminUser()` 按 `created_at_ms` 升序排序打印日志提示；若旧版副管理员创建时间早于新版初始化时间，仍可用原 `admin` 账号密码正常登录，且归属关系均已按 `bot-owners.json` 还原。
