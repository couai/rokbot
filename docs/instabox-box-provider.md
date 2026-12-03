# Instabox 云端 box 接入方案

> 状态：提案（分支 `feat/instabox-box-provider`，不合 main）。
> 目标：让 RokBot 的「电脑」既可以跑在本机 docker compose 里的 `box` 容器，也可以跑在 Instabox 的云端机器上，
> 而 Host 侧看到的仍是同一套 Exec / 窗口 / noVNC 协议。

## 1. 现在 box 是怎么来的

分两种部署，Host 看到的是一样的接口，差别只在「这些接口指向谁」：

```
                     ┌────────────────────────── Host 容器 ──────────────────────────┐
                     │ host.mjs → library.SandHost → LoopbackSandBox (remote-box 适配) │
                     │  · ROKBOT_BOX_HOST / ROKBOT_BOX_TOKEN                          │
                     │  · ROKBOT_EXECUTION_URL（可选，分体部署时由 execution gateway 提供）│
                     └──────────────┬──────────────────────────────┬─────────────────┘
                                    │ Exec gRPC / 窗口路由          │ noVNC（VNC_URL）
                     ┌──────────────▼───────────────┐  ┌────────────▼──────────────┐
                     │ box 容器 1337(exec) 1339(窗口)│  │ box 容器 6081(共享 noVNC) │
                     │ 14000+i(fork exec)           │  │                           │
                     └──────────────────────────────┘  └───────────────────────────┘
```

- **同机部署（`release/compose.yaml`）**：`box` 是 Host 的兄弟容器，`ROKBOT_BOX_HOST=box`，
  Host 直接部到 `box:1337` / `box:1339` / `box:6081`。`ROKBOT_BOX_BUILTIN=1` 表示「Host 就在 box 旁边」。
- **分体部署（`release/compose.execution.yaml`）**：`gateway` 容器把上面三个端口收拢成一个
  `rokbot-execution/v1` 端点（`/health`、`/exec/...`、`/windows/...`、`/vnc/<slot>/...`，`Bearer <NODE_TOKEN>`），
  可选套 Tailcat 隧道。Host 侧把它填进「执行节点」配置（`host-config/execution-node.json`），
  `host/server/execution-node.mjs` 负责校验、健康检查、noVNC 显示号解析。
- **box 的创建**：目前**只由 compose 声明**。没有任何「建机」逻辑——`box` 服务在 `docker compose up` 时被创建，
  生命周期就是容器的 `restart: unless-stopped`。Host 不认识「开机/关机/销毁」这三个动词。

结论：**Host 侧没有 box provider 抽象，也没有建机接口**。要接 Instabox，不能只加一个客户端，
得先定义 provider 契约，再把「进程外的一个箱子」的创建/唤醒/暂停/销毁接到这个契约上。

## 2. 为什么 Instabox 的位置刚好合适

Instabox 的机器模型和我们的分体部署**几乎同构**：

| 我们需要 | Instabox 提供 |
| --- | --- |
| 一台跑 Linux/docker 的机器 | `POST /v1/machines`（模板 `agent-browser`，4C/8G/20G `/data`） |
| 在机器里起/停容器 | `POST /v1/machines/{id}/exec`，`bash -lc`，返回 `{stdout,stderr,exitCode,timedOut,truncated,oomKilled}` |
| 机器休眠/唤醒 | `suspend` / `resume` / `start` / `stop` / `wake`，均为异步 `202` + operation |
| 把端口暴露给 Host | `POST /v1/machines/{id}/ports` `{port}` → `https://<port>-<sbx>.instabox.tech` |
| 私有端口 | `access: private` + `?token=` / `Authorization: Bearer ibp_...` |
| 机器可被销毁 | `DELETE /v1/machines/{id}`（必须 `X-Confirm-Delete: <id|name>`） |

实测（`box-test`，2026-11-30/12-01）：

- `GET /v1/machines` 返回一台 running 机器，`runtime.ready=true`；
- 机器内 `docker 29.8.2`，`user` 在 `docker` 组，`/data` 20G 持久盘；
- 机器内监听 `1337 / 1338 / 1339 / 22`（这是 Instabox 模板自带的 agent 端口，**不是** RokBot 的 box）；
- `GET /v1/machines/{id}/ports` 已经公开了 1338/1339；
- 公网 `https://1339-agrc2...instabox.tech/` 从 mbp 可达（HTTP/2 直通，426/404 都是应用自己回的）。

**关键限制：Instabox 只按端口做 HTTP 反代。** 它没有 `docker.sock` 意义上的网络直通，
也不能把「同一台机器上的多个端口」聚合成一个 `:8443` 端点。所以映射方式是：

1. 在 Instabox 机器里跑我们自己的 `execution-gateway`（镜像 `Dockerfile.execution`）+ `box` 容器（`compose.execution.yaml`）；
2. 把这个 gateway 的 8443 端口 `POST /ports` 公开成 `https://8443-<sbx>.instabox.tech`；
3. Host 的执行节点 URL 就填这个 HTTPS 地址（`execution-node.mjs` 已要求 HTTPS 或私有网络）。

这样 Host 侧**零改动**就能用上云端 box——`execution-node.mjs` 早就是为这种「外部机器」设计的。

## 3. Provider 契约

新增 `host/runtime/box-provider.mjs`，只定义与具体云无关的契约：

```js
/** @typedef {'running'|'starting'|'suspended'|'stopped'|'unknown'} BoxState */

// interface BoxProvider {
//   id(): string
//   describe(): { kind, machineId, name }
//   ensureRunning(opts): Promise<{ state, endpoint, boxToken, publishedPorts }>
//   ensureBox(opts): Promise<{ containerId, image }>   // 拉镜像 + 起/复用 box 容器
//   exec(cmd, opts): Promise<{ stdout, stderr, exitCode, timedOut }>
//   suspend(): Promise<void>
//   destroy(): Promise<void>
//   close(): Promise<void>
// }
```

- 默认 provider 为 `local`：`ensureRunning` 只做健康检查（`/health`），`ensureBox` 视为 compose 已管理，
  `exec/suspend/destroy` 抛 `E_UNSUPPORTED`。**默认行为完全不变**。
- 新 provider 为 `instabox`，在 `ROKBOT_BOX_PROVIDER=instabox` 时启用。

工厂：

```js
export function createBoxProvider(env = process.env, deps = {}) // → local | InstaboxBoxProvider
```

Host 接入点只有一处：`host/runtime/host.mjs` 在 `connectExecutionNode` 之前，
若 `ROKBOT_BOX_PROVIDER=instabox` 则 `ensureRunning()` 并把 `endpoint/boxToken` 写回 `executionNode` 配置。
**默认路径不经过这段代码。**

## 4. Instabox 实现映射

`host/runtime/instabox-provider.mjs`，只依赖 `fetch`（Node 22 自带），不引入 SDK。

| 契约方法 | Instabox 调用 |
| --- | --- |
| `ensureRunning` | `GET /v1/machines/{id}` → 若 `state!=running` 则 `POST .../resume` 或 `.../start`（`Idempotency-Key`）→ 轮询 `GET` 直到 `state=running && runtime.ready`（指数退避，总预算默认 180s）→ `GET .../ports` 找到 8443 → `https://8443-...` |
| `ensureBox` | `exec` 执行 `docker pull`（带重试）→ `docker compose -f compose.execution.yaml up -d`（在机器 `/data/rokbot` 下，使用 `INSTABOX_BOX_TOKEN` 生成的 node token）→ 轮询 `GET {endpoint}/health` 直到 `ready` |
| `exec` | `POST /v1/machines/{id}/exec` `{cmd, timeoutSeconds, cwd}`；`connection reset`/`ECONNRESET`/`5xx`/`timeout` 走指数退避（默认 4 次，250ms 起，×2，上限 8s，带 jitter）；`409 operation_conflict` 视为可重试；`401/403/404` 立即失败 |
| `suspend` | `POST /v1/machines/{id}/suspend`（`Idempotency-Key`）；已是 suspended 直接返回 |
| `destroy` | `POST /v1/machines/{id}/suspend` 不适用；`DELETE /v1/machines/{id}` + `X-Confirm-Delete: <id>`；**默认 refuse**，除非构造时显式 `allowDestroy: true` |
| `close` | 释放 keep-alive agent，不做网络副作用 |

状态映射：

| Instabox `state` / `desiredState` | provider `BoxState` |
| --- | --- |
| `running`（`runtime.ready` 可能还未 true） | `running` / `starting` |
| `suspended` / `paused` | `suspended` |
| `stopped` | `stopped` |
| `starting` / `restoring` / `creating` / `resuming` | `starting` |
| 其它 / 404 | `unknown`（`404` 抛 `E_MACHINE_NOT_FOUND`） |

## 5. 凭据

- **只用环境变量**：`INSTABOX_API_KEY`（`ibk_` 开头，56 字符）。
  缺失时构造函数直接抛 `E_INSTABOX_API_KEY_MISSING`，错误信息只说「未配置」，
  **绝不回显任何 key 片段**，也不打印 `Authorization` 头。
- 机器侧 node token 由 provider 用 `crypto.randomBytes(32).toString('base64url')` 生成，
  通过 `exec envs` 传给 compose，不落盘到仓库。
- 日志脱敏：`redact()` 会把 `ibk_...` / `ibp_...` / `Bearer ...` 替换为 `<redacted>`；
  错误对象只保留 `status`、`code`、`requestId`。
- 测试里所有 key 都是 `ibk_test_...` 假值。

## 6. 错误与重试

错误码统一 `code` 字段，便于 Host 判分支：

```
E_INSTABOX_API_KEY_MISSING   配置缺失，不重试
E_INSTABOX_UNAUTHORIZED      401/403，不重试（换 key）
E_MACHINE_NOT_FOUND          404，不重试
E_MACHINE_BUSY               409，可重试
E_TIMEOUT                    exec 超时或 ready 轮询超预算，可重试（上层决定）
E_NETWORK                    连接被重置 / DNS / TLS，指数退避重试
E_REMOTE_EXIT                exec 返回非 0，带 stdout/stderr/exitCode，不重试
E_IMAGE_PULL                 docker pull 失败（带最后 20 行 stderr），可重试一次
E_UNSUPPORTED                 local provider 不支持的动词
```

镜像拉取的重试单独一把：`pullImageWithRetry()` 在机器里用 `sh -c` 循环 3 次，
每次 `docker pull ... 2>&1 | tail -n 20`，失败原因原样带回，便于定位
（`box-test` 上确实出现过 `read: connection reset by peer`，重试后成功）。

## 7. box-test 实测记录

机器：`box-test`（`m_agrc2yo4ehyvfmw4va36ugpnrm`），x86_64，4C/8G，`/data` 20G，docker 29.8.2，
`user` ∈ `docker` 组。机器本身**没有**被 suspend 或删除。

**磁盘准备（一次性，见风险 6）**

```bash
sudo sh -c 'echo {"data-root":"/data/docker"} > /etc/docker/daemon.json'
sudo sh -c 'sed -i ... /etc/containerd/config.toml'   # root = "/data/containerd"
sudo systemctl restart containerd docker
```

**拉镜像**（首轮因 root 盘空间不足失败，迁到 `/data` 后成功）

```
ghcr.io/hongfaqiu/rokbot-box-input:7891cb0   → Downloaded newer image, 8.6G in /data/containerd
```

`provider.pullImage()` 在同一台机器上再跑一次：`pulled ghcr.io/hongfaqiu/rokbot-box-input:7891cb0 on attempt 1`。

**provider 真实调用**（Node 直接 import，key 只走环境变量，输出已脱敏）

```
provider: instabox {"kind":"instabox","machineId":"m_agrc2yo4...","baseUrl":"https://api.instabox.sh","gatewayPort":8443}
status:   running m_agrc2yo4... box-test
exec exit: 0
  x86_64
  user
  rokbot-instabox-smoke Up 16 seconds
pullImage: pulled ghcr.io/hongfaqiu/rokbot-box-input:7891cb0 on attempt 1
ensureRunning state: running endpoint: https://8443-agrc2yo4....instabox.tech access: public
```

**最小容器（手工起，走 Instabox exec）**

```
docker run -d --name rokbot-instabox-smoke --shm-size 1g -p 18081:8790 <image> sleep 900
→ 69029bf06ade  Up 6 seconds
docker exec rokbot-instabox-smoke sh -lc "uname -m && id && echo instabox-ok-$(date +%s)"
→ x86_64 / uid=0(root) / instabox-ok-1796083431
docker rm -f rokbot-instabox-smoke
→ docker ps -a --filter name=rokbot 为空（镜像保留，机器保留）
```

网关端口 `https://8443-...instabox.tech` 目前是 `502`：端口已公开，但机器里还没起 gateway，
符合预期。

## 8. 未覆盖的风险

1. **gateway 端口公开**：`POST /ports` 默认是 `public`——拿到 URL 的人就能访问 gateway。
   gateway 自身有 `Bearer NODE_TOKEN`，但 443 上仍然暴露了一个登录面。
   建议用 `access: private` + `tokenUrl`（`?token=` 一次即种 cookie），或前置一层 Cloudflare Access。
   **此项需要用户拍板**：公开 vs 私有端口。
2. **raw TCP 不可用**：`protocol: tcp` 仅付费计划且预览中（`403`）。fork exec 的 14000+ 端口
   无法逐个公开（16 个端口上限），所以 **fork 窗口在 Instabox 上不可用**，
   只能走 `SAND_BOX_MAX_WINDOWS=1` 的单窗口模式。这是功能降级，不是 bug。
3. **autoSuspend**：机器 `autoSuspendAfterSeconds=1800`，闲置 30 分钟会休眠。
   Host 侧没有任何「唤醒」入口，所以会在用户下一次发消息时卡住。
   provider 的 `ensureRunning` 只有在启动时跑一次；运行期唤醒要另做（建议 Host 收到 502/连接失败时回调 provider）。
4. **镜像体积**：9.15G，机器 `/data` 20G。一次拉取 + 一个容器够用，但做不了多版本并存。
5. **网络**：`box-test` 出站到 ghcr 偶发 reset；Instabox 自身没有 Clash，比本机干净，但仍不稳定。
6. **磁盘摆放（实测踩到的坑）**：`box-test` 是 16G root + 20G `/data`。docker 默认的
   `data-root` 和 containerd 的 `root` 都在 root 盘上，9.15G 镜像会撑爆 root 盘
   （`no space left on device` / `libQt6Widgets.so` 解层失败）。
   **只改 docker `data-root` 不够**——containerd 有自己的 store。实测可行的做法：
   `/etc/docker/daemon.json` 设 `data-root=/data/docker`，
   `/etc/containerd/config.toml` 设 `root="/data/containerd"`，然后重启 containerd 与 docker。
   这属于机器的初始化，不是 provider 的职责；provider 只负责把失败原因带回来。
   正式接入时应把这一步做进机器模板或 `ensureBox` 的前置检查。

7. **成本**：`free: true` 的机器，长期跑法需要确认额度；`maxRunMinutes=480`。
8. **Host 侧改动面**：本 PR 只做到 provider + 默认不变 + 实测，**没有**把 `ensureRunning` 接进 `host.mjs`，
   也没有 UI 入口。接入需要单独一个 PR（涉及启动顺序与失败语义）。

## 9. 本 PR 的范围

- [x] `host/runtime/box-provider.mjs`：契约 + `local` provider + 工厂
- [x] `host/runtime/instabox-provider.mjs`：Instabox 实现（exec / 状态映射 / 重试 / 脱敏）
- [x] `host/tests/instabox-provider.test.mjs`：mock HTTP，不打死真实 API
- [x] `docs/instabox-box-provider.md`：本文
- [ ] 接进 `host.mjs` 启动流程（下一 PR）
- [ ] UI 里选 box 来源（下一 PR）

## 5. 管理页面里怎么选 Box（全局默认 / 按 Bot）

所有 Box（本机自带、远程执行节点、Instabox 云电脑）都在「设备与连接 → 执行环境」页的**已注册 Box 列表**里，
并且可以在这页直接决定谁用哪台：

| 想做的事 | 在这页怎么点 | 落到哪里 |
| --- | --- | --- |
| 让没有单独指定的 Bot 都改用某台 Box | 列表里那台的「设为全局默认」，或在「全局默认 Box」下拉里选它 | `boxes.json` 里该条 `isDefault: true`，其余清掉 |
| 让某一台 Bot 单独用某台 Box | 「Bot 使用的 Box」里那个 Bot 的下拉选它 | `host-data/agents/<botId>/box-settings.json` 的 `executionBoxId`，同时写 `boxes.json` 的 `botBindings` |
| 让某一台 Bot 不跑 Box 能力 | 那个 Bot 的下拉选「不使用 Box」 | `executionBoxId: "none"`，**不会**回落到任何 Box |
| 取消单独指定、跟随全局默认 | 那个 Bot 的下拉选「跟随全局默认」 | `DELETE /admin/api/bots/{botId}/box`，文件与 `botBindings` 一起清掉 |

几个容易踩的点：

- **本机 Box 不在 `boxes.json` 里**。它由 `ROKBOT_BOX_HOST` / `ROKBOT_EXECUTION_URL` 决定，id 是 `env-local-box`
  或 `env-execution-node`，`BoxRegistry.list()` 会把它作为 `builtin: true` 的一条合并到末尾，所以能显示、能选、
  能给 Bot 单独绑定，但**不落盘**。把它设为全局默认的实现是「把其它条目的 `isDefault` 全部清掉」，
  因为解析顺序是「有 `isDefault` 就用它，否则先看本机 Box，再看第一台可用 Box」。
- **`ROKBOT_BOX_BUILTIN=1` 和「本机 Box 进不进列表」是两件事**。前者只决定 noVNC 显示号从哪解析；
  后者只看有没有 `ROKBOT_BOX_HOST` / `ROKBOT_EXECUTION_URL`。
- **旧入口仍在**：「远程执行节点（单节点旧入口）」表单写的是 `execution-node.json`，注册了多台 Box 后它的
  `enabled` 不再有优先权，改 Box 请用上面的列表与下拉。
- `GET /admin/api/boxes` 现在额外返回 `defaultBoxId`（全局默认那台的 id，本机 Box 为默认时也算），
  页面用它渲染「跟随全局默认」当前指向谁。
