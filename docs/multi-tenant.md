# 多用户（多租户）

一台 Host 可以让多个人共用：管理员管 Host，普通用户（成员）只用自己名下的 Bot。每个人的 Bot、记忆、笔记、资料库、画布、设备和会话互相看不到，对方的资源与不存在的资源同样返回 404。本文说明怎么开、怎么用，以及目前还做不到的事。

> 遇到具体报错（例如容器内启停每用户 Box 返回 503、回滚记忆合并为 0、成员登录被拒等），见[多用户排障手册](multi-tenant-troubleshooting.md)。

## 角色

| 角色 | 能做什么 |
| --- | --- |
| 管理员（`admin`） | 登录管理页；增删改用户、改角色、禁用启用、签发配对码、改密码；读写所有 Host 级配置；看全 Host 的用量报表 |
| 普通用户（`member`） | **不能登录管理页**（拿到 403，不建立会话；页面会给出明确提示并指向网页版/客户端登录入口 `/web/login`）；用自己的用户名密码或管理员签发的配对码登录客户端和网页版；只管自己名下的 Bot、记忆、笔记、资料库、画布、设备；Host 级配置（如 `POST /api/getHostSettings`）只能经客户端只读读取，个人时区与 `displayName` 可改；**`GET`/`PUT /local/model` 对普通用户直接返回 403**（而非只读 200） |

管理员除了主管理员（`id: default`）外可以有多名；管理员不能禁用或降级自己当前登录的账号，也不能移除最后一名管理员。

## 添加用户

两种方式，都需要管理员登录管理页（「账号与系统 → 用户」页）。

1. **管理员直接建号**：「用户」页新建，填用户名和密码。不填角色的默认是成员。建号时会一并建立该用户的目录，失败会回滚，不会留下没有工作目录的账号。
2. **邀请链接自助注册**：「用户」页生成一条邀请链接（单次有效，可吊销）。把链接发给对方，对方打开公开落地页（`/invite/<token>`）自己设用户名和密码完成注册。链接用过一次即失效（再次访问 `/api/public/invites/<token>` 返回 410 Gone）。

成员登录后不能自己改 Host 后台的东西，但可以**改自己的密码**（客户端 / 网页版的账号设置里）。管理员也能替任何用户重置密码或签发配对码——反过来，这也意味着管理员能以该用户身份登录，这是目前成员入门的主要途径。

## 数据隔离

多租户数据分布在两套目录根下（不要混为一谈）：

- **`ROKBOT_DATA_DIR`（容器内默认 `/data`）**：
  - 账户与归属元数据：`/data/tenants.json`、`/data/tenants-migration.json`
  - 每个用户的资料库与配置：`/data/tenants/<用户 id>/library/`、`/data/tenants/<用户 id>/library-index.json`、`/data/tenants/<用户 id>/profile.json`（主管理员 `default` 的个人资料仍在 `/data/user-profile.json`）
  - 成员笔记：`/data/tenants/<用户 id>/notes/`（主管理员 `default` 的笔记仍在 `/data/notes/`）
- **`ROKBOT_HOST_DATA_DIR`（镜像部署默认 `/data/runtime/host-data`，裸源码部署默认 `<dataDir>/host-data`）**：
  - 运行时归属镜像：`<ROKBOT_HOST_DATA_DIR>/tenants/bot-owners.json`（镜像内即 `/data/runtime/host-data/tenants/bot-owners.json`，运行时靠它决定 Bot 读取哪个用户的记忆目录）
  - 每个用户的记忆与工作区：`<ROKBOT_HOST_DATA_DIR>/tenants/<用户 id>/user-memory/`、`<ROKBOT_HOST_DATA_DIR>/tenants/<用户 id>/box-workspace/`

网关与本地路由按 Bot 归属校验：

- 成员读不到、写不到别人的 Bot（转录、改名、回滚对话、删除、附加文件、群聊、发消息）；`/events` 推送按频道和 Bot 过滤；成员的连接器状态检查不再会替别人发起 OAuth 授权。
- 他人的资源和不存在的东西返回同一个 404，路径穿越返回 400 / 403 / 409，Host 级写操作（以及 `/local/model` 读写）对成员返回 403。

## 升级与迁移

第一次启动多用户版本时，Host 会把存量数据迁移到主管理员名下：

- `agents/*` 记为主管理员名下；
- `<ROKBOT_HOST_DATA_DIR>/user-memory/` 原子拷贝到 `<ROKBOT_HOST_DATA_DIR>/tenants/default/user-memory/`；
- `<ROKBOT_DATA_DIR>/library/`、`library-index.json` 原子拷贝到 `<ROKBOT_DATA_DIR>/tenants/default/`；原文件保留，保留修改时间；符号链接不跟随，并记进 `tenants-migration.json`。

迁移是幂等的，重复启动不会重复拷贝。

### 回滚与重新迁移

升级之后如果想退回旧版本，除了切回旧镜像（`rokbot rollback`），还可以先把多用户数据合并回旧路径：

```bash
rokbot tenants status [--json]      # 查看迁移状态：completed / rolled_back / pending
rokbot tenants rollback [-y] [--json]  # 把所有用户的数据合并回旧路径，并标记为 rolled_back
rokbot tenants migrate [-y] [--json]   # 显式重新迁移（在 rolled_back 后恢复多租户模式时使用）
```

实际行为说明：

- `rokbot tenants rollback` 会先停 Host，用同一镜像的临时容器完成合并，再启回来；输出会逐个列出**每个用户**合并回旧路径的记忆、资料库和笔记文件数。
- 对非主用户与主管理员重名的记忆或笔记文件，回滚不会覆盖主管理员文件，而是写入 `merged-from-<用户 id>/` 子目录。
- 各用户的数据仍保留在 `tenants/<id>/` 下，没有删除。
- **重启同一新版 Host 会尊重 `rolled_back` 状态，不会自动重新迁移**；只有显式执行 `rokbot tenants migrate`（或源码模式执行 `node host/tools/host-tenant.mjs migrate`）时才会重新迁回 `completed` 并把回滚期间写入旧路径的数据合并回 `tenants/default/`。
- 源码模式（或手动执行工具）请传对两个目录根：`ROKBOT_DATA_DIR` 与 `ROKBOT_HOST_DATA_DIR`（或 `--data-dir` 与 `--host-data-dir`，工具也会自动回退读取 `ROKBOT_STATE_DIR` 或探测 `<dataDir>/runtime/host-data`）。

## 多用户 Box 分配模式（三档可配置）

Host 支持在配置文件（`tenants.json` 的 `tenantBox` 字段）及管理后台「用户」页实时配置和切换 Box 分配模式，老配置缺省 `tenantBox` 时自动回填默认 `per-user`（无需重启 Host 即可生效）：

```jsonc
{
  "tenantBox": {
    "mode": "per-user",
    "shared": {
      "image": "rokbot-box:latest",
      "cpuLimit": 4,
      "memoryMb": 8192,
      "idleStopMinutes": 60
    },
    "perUser": {
      "defaultPreset": "standard",
      "maxRunning": 8
    },
    "advanced": {
      "provider": "local-docker",
      "externalUrl": null,
      "pool": { "maxContainers": 8, "defaultPreset": "standard" },
      "perUserOverrides": {}
    }
  }
}
```

### 三档语义说明

1. **`shared`（共享模式 / 穷鬼版）**：
   - 全 Host 只运行一个固定名字的容器（如 `rokbot-tenant-box-shared`），所有用户共用该容器，空闲超时按整个共享容器回收。首次初始化时 `shared.image` 会继承环境变量 `ROKBOT_BOX_IMAGE`（未设置时回退 `rokbot-box:latest`），已落盘的旧配置不会被覆盖；`shared.idleStopMinutes` 合法范围为 `5–1440` 分钟（默认 `60` 分钟，下限为 `5` 分钟而非 `1` 分钟）。
   - **文件系统隔离方案与原因**：采用 **Docker 命名卷（`/data/users`）+ `0711` 根目录 + 确定性非 root POSIX UID（`20000–59999`）+ `0700` 每用户工作目录（`/data/users/<userId>`）+ 按请求注入 `--user <uid>:<uid> -w /data/users/<userId>`**。之所以不采用宿主机 bind mount，是因为 macOS Docker Desktop (VirtioFS) 等挂载层会忽略或改写容器内 `chown`/`chmod`；而命名卷由 Linux 内核 ext4 原生强制执行 POSIX 权限——用户不仅 `cat` 不到别人文件，连 `ls /data/users` 也因 `0711` 被内核直接拒绝（`Permission denied`）。相比单纯 `-w` 切换 workdir，即使进程执行 `cd ..` 或绝对路径访问也无法越界。
   - 边界说明：共享模式下同一容器内共享进程命名空间与外网出口，强容器/网络隔离场景请使用 `per-user` 或 `advanced`。

2. **`per-user`（每用户独立模式，默认）**：
   - 每个用户按需拉起独立容器与独立 Docker bridge 网络，平时不预启动、空闲后自动停，一个用户的容器在网络上碰不到另一个用户的容器；
   - 所有用户共用 Host 配置的同一张 box 镜像（由 `.env` 的 `ROKBOT_BOX_IMAGE` 传入 Host 容器），不接受用户自定义镜像；
   - 默认配额（`perUser.defaultPreset`：`standard` 2核4G / `high` 4核8G）与最大并发容器数（`perUser.maxRunning`，范围 `1–256`，默认 `8`）可在 Host 配置中调整，单用户配额（含 `idleStopMinutes`，合法范围 `5–1440` 分钟，默认 `30` 分钟）也可在「用户」页按用户覆盖；
   - **`per-user` 模式同样具备并发排队上限**：当活跃容器达到 `perUser.maxRunning` 上限时，新的启动请求会进入 **FIFO 排队**（`POST /admin/api/users/<id>/box/start` 返回 `HTTP 202` + `state: "queued"` 与队列位置，并非只有 `advanced` 模式才有排队），待已有容器停止或空闲回收后自动按序拉起；
   - 在「用户」页可以查看每个用户 box 的状态（未启动 / 启动中 / 运行中 / 排队中 / 启动失败 / 已禁用，以及端口或地址与最近报错）、一键启动（`/admin/api/users/<id>/box/start`）或停止（`/admin/api/users/<id>/box/stop`）；**停止 box 和删除用户都会清理其容器与对应的独立 Docker 网络**。

3. **`advanced`（进阶模式）**：
   - 支持 `provider=local-docker`（本地 Docker 池）与 `provider=external`（外部 Box 管理服务：`externalUrl` 为空时自动回退到环境变量 `ROKBOT_BOX_MANAGER_URL`，两者皆未配置时 `PUT /admin/api/tenant-settings` 返回 400）两种后端；
   - 支持 `perUserOverrides` 按用户覆盖配额规格（如 `"u_alice": "high"`）或指定独立主机（`{"preset": "high", "dedicatedHost": "https://..."}`）；
   - 当活跃容器达到 `pool.maxContainers` 上限时，新请求同样进入 **FIFO 排队状态**（`HTTP 202` + `state: "queued"` 与队列序号），待已有容器停止或空闲回收后自动按序拉起。

### 管理接口与后台交互

- `GET / PUT /admin/api/tenant-settings`：读写 `tenantBox` 配置，切换模式时立即清理旧模式遗留的容器与独立网络（例如切到 `shared` 时立即停掉所有每用户容器；切离 `shared` 时停掉共享容器）。
- `GET /admin/api/users`：每个用户的 `box` 状态对象附带 `effectiveMode`、`provider` 与排队信息 `queue`。
- 后台「用户」页顶部展示当前模式、活跃/排队统计以及运行环境可用性提示，切换模式或执行提供方会弹出二次确认并写明清理影响，确认后立即生效。

### 镜像模式下 `box/start` 的真实前提（以及为什么默认提示是正常状态）

标准镜像部署的 `host` 容器默认启用了安全加固（`cap_drop: ALL`、`no-new-privileges:true`），构建镜像时默认 `WITH_DOCKER_CLI=0`（不装 `docker` CLI），Compose 中也没有挂载宿主机 `/var/run/docker.sock`。**这是预期且正常的安全默认状态**（不是部署损坏）：

1. 在该默认状态下：
   - `GET /admin/api/tenant-settings` 与 `GET /admin/api/users` 的 `boxRuntime` 会返回 `reasonCode: "docker-cli-missing"` 与 `expectedInContainer: true`；
   - 管理后台「用户」页顶部会显示**中性说明卡片**（默认折叠开启步骤），不会再作为橙色告警报错；
   - 若用户尚未开启任何 Box 编排路径却点击「启动 Box」或调用 `POST /admin/api/users/<id>/box/start`，接口仍会如实返回 **HTTP 503**（`code: "tenant-box-unavailable"`），说明当前未启用容器内编排能力。
2. 如需开启每用户按需 Box，有以下三条路径：
   - **路径 A · 外部 Box 管理服务（推荐，公网/多租户生产首选）**：在 `.env` 中设置 `ROKBOT_BOX_MANAGER_URL`（以及可选 `ROKBOT_BOX_MANAGER_TOKEN`），由宿主机侧或独立守护进程通过 HTTP 接口（`POST /boxes/:userId/start` 与 `POST /boxes/:userId/stop`）代为启停容器，无需把 Docker socket 暴露给 Host 网关容器。
   - **路径 B · 让容器内 Host 直接管理 Box（需自行评估安全代价）**：
     1. 构建包含 Docker CLI 的 Host 镜像（默认关闭，仅传参时安装）：
        ```bash
        python3 host/release/build-docker.py --with-docker-cli --image rokbot-host:box-manager
        # 若直接调用 docker build：
        # docker build --build-arg WITH_DOCKER_CLI=1 -f host/release/Dockerfile.host ...
        ```
     2. 在 `.env` 中指定新镜像并填入宿主机 `/var/run/docker.sock` 的 GID（Linux 下可通过 `stat -c '%g' /var/run/docker.sock` 查看，macOS 为 `stat -f '%g' /var/run/docker.sock`）：
        ```env
        ROKBOT_HOST_IMAGE=rokbot-host:box-manager
        ROKBOT_DOCKER_GID=999
        ```
     3. 在 `host/release/docker-compose.images.yml` 的 `services.host` 下取消注释 `group_add` 与 `/var/run/docker.sock` 挂载：
        ```yaml
        services:
          host:
            group_add:
              - "${ROKBOT_DOCKER_GID:-999}"
            volumes:
              - host-data:/data
              - /var/run/docker.sock:/var/run/docker.sock
        ```
     4. 重建并启动容器：`docker compose --env-file .env -f docker-compose.images.yml up -d`（或 `rokbot up`）。
     > **安全代价提示**：挂载 `/var/run/docker.sock` 等价于把宿主机 Docker 守护进程（实际上接近宿主机 root）的控制权交给 Host 容器；若 Host 暴露在公网或存在未受信任访问，请优先使用路径 A（`ROKBOT_BOX_MANAGER_URL`）。
   - **路径 C · 源码/宿主机直跑模式**：直接在装有 Docker CLI 且有权限访问守护进程的宿主机上运行 Host 服务。

## 已知局限（阶段一）

1. **Host 级连接器凭据全 Host 共用**：成员不能写入或重新授权 Host 级连接器；每用户凭据留到后续阶段。
2. **配置备份、自动审批规则是全 Host 的**：管理员能导出所有用户的 Webhook 列表等；自动审批的「始终允许」和审计日志目前只有管理员能看。
3. **成员的 Bot 不能通过对话里的工具再建 Bot**：运行时无法写归属记录，先拒绝，避免建出来的 Bot 落到主用户名下。
4. **没有归属记录的 Bot 归主管理员**：由导入、迁移网关等途径创建的 Bot 默认属于主管理员。
5. **闭源 harness 内置工具未审计**：阶段一只限定了 RokBot 运行时提供给核心端口。
6. **降级到旧版本时**：旧版不认识 `users[]`，成员的会话和设备在旧版里等同管理员；回滚后再显式执行 `rokbot tenants migrate` 时，降级期间写入旧路径的新增/更新文件会合并回 `tenants/default/`。数据不会丢，但版本来回切时仍需留意。
