# 把 Portico 挂到 Obot 上（TypeScript 版）

> 正式环境（单机、企业微信入口、db 模式、受限数据库账号）的完整步骤见 [production.md](production.md)。本文是各组件的配置说明与原理。

本文是操作手册。它由 `poc/DEPLOY-OBOT.md` 迁移而来（PoC 已在迁移第 6 步删除，
参考实现保留在附注 tag `poc-python-final` 上），**启动方式改为 TypeScript 版**。

依据：Obot `1bdd468`（v0.28.2，2026-11-20）的源码阅读，以及本机对 TS 版的实测。

> 证据等级：`[源码]` 已读 Obot/Portico 源码确认 · `[实测]` 本机跑过 · `[未验证]` 需在有 Docker / Obot 的环境补测

---

## 0. 前置条件

### 0.1 Obot 侧

| 项 | 说明 |
|---|---|
| 容器运行时 | **必需**。`MCPRuntimeBackend` 只有 `docker` / `kubernetes` / `k8s` 三个取值，没有"不启用" `[源码]` |
| 数据库 | **可选**。默认 DSN 是 `sqlite://file:obot.db?...`，无需 PostgreSQL `[实测]` |
| 端口 | 默认 8080（HTTP），内部 apiserver 另起一个端口 `[实测]` |

启动命令（本机实测有效，除 Docker 外全部通过）：

```bash
./obot.exe server \
  --http-listen-port 8080 \
  --mcpruntime-backend docker \
  --disable-update-check
```

启动日志中应看到：

```
Connecting to database  dsn=sqlite://file:obot.db?...
Database migrations completed successfully
```

若出现 `failed to initialize Docker backend`，即缺 Docker，属本文档覆盖面之外。
（官方推荐的 `docker run` 命令带 `-v /var/run/docker.sock:/var/run/docker.sock`，
这意味着拥有创建 MCP Server 权限的 Obot 用户可以操作宿主机 Docker，生产环境不要这样部署。）

### 0.2 Portico 侧

| 项 | 说明 |
|---|---|
| Node.js | **≥ 24.18.0**（`package.json` 的 `engines`；源码由 Node 原生类型擦除直接运行，不需要构建） |
| pnpm | 10.28.0（`packageManager` 字段已固定） |

```bash
pnpm install --frozen-lockfile
```

## 1. 启动 Portico

```bash
PORTICO_GATEWAY_SECRET="$(openssl rand -hex 32)" \
PORTICO_HOST=127.0.0.1 \
PORTICO_PORT=8099 \
pnpm mcp:serve
```

记下这个 `PORTICO_GATEWAY_SECRET`，第 2.3 步要用。

### 环境变量

| 变量 | 默认值 | 说明 |
|---|---|---|
| `PORTICO_GATEWAY_SECRET` | 无（**必填**） | 网关共享密钥。**至少 16 个字符**，且不能全是空白；不满足则进程以退出码 1 结束 |
| `PORTICO_HOST` | `127.0.0.1` | 监听地址。默认只绑本机；空串或全空白会被拒绝（不会悄悄绑到 `0.0.0.0`） |
| `PORTICO_PORT` | `8099` | 只接受 1–65535 的十进制整数；`0`、`0x1f90`、`1e3`、空串都会让进程以退出码 1 结束 |
| `PORTICO_ORG_ID` | `org-demo` | 租户 ID，写进审计与 actor |

适配器暴露 streamable HTTP 端点：`http://<host>:8099/mcp`。

**默认绑 127.0.0.1 是有意的。** 这个端点没有 TLS，只该被同一台机器或同一 Pod 内的网关访问。
跨机部署时，把它放在私有网络里（见 2.4），而不是改成 `0.0.0.0` 了事；确实要绑所有地址时显式写
`PORTICO_HOST=0.0.0.0`，别依赖"留空"。

### 验证启动

```bash
pnpm smoke:mcp
```

它会自己在随机端口起一份服务、跑完六步、再关掉，不依赖上面那个常驻进程。期望输出：

```
[1] 握手成功 server=portico version=0.0.0
[2] 工具列表 ["crm_customer_update_note","erp_order_search","list_capabilities"]
[3] 华南销售 → 区域=["south-china"] 行数=30
[4] 华北销售 → 区域=["north-china"] 行数=30
[5] 越区查询 → FORBIDDEN
[6] 伪造身份（无网关密钥）→ HTTP 401 拒绝
```

`[6]` 是 HTTP 401 而不是工具级的 `UNAUTHORIZED`：D-33 之后，**所有** `/mcp` 请求都先校验
网关密钥，没有密钥连握手都过不去。

## 2. 在 Obot 中注册为 remote MCP Server

### 2.1 runtime 必须是 `remote`

`[源码]` `apiclient/types/obotheaders.go`：

```go
func SupportsObotHeaders(runtime Runtime) bool {
    return runtime == RuntimeRemote || runtime == RuntimeContainerized
}
```

`runtime=openapi`（Obot 自带的 OpenAPI 自动包装）**拿不到**调用人归属头。
带身份与细粒度数据权限的能力，一律走 remote——这是本项目不用 Obot OpenAPI hosting 的代码级依据。

### 2.2 勾选 injectObotHeaders

至少要勾这两个：

| Header | 用途 |
|---|---|
| `X-Obot-User-Id` | 数据归属键（例如客户 owner 比对） |
| `X-Obot-IDP-Groups` | 权限与数据范围来源，CSV 编码 |

可选：`X-Obot-User-Name`、`X-Obot-User-Email`、`X-Obot-IDP-User-Id`。

`[源码]` 组的取值来自 `caller.GetExtra()["auth_provider_groups"]`——即企业 IdP 登录时带过来的
组声明，不是 Obot 自己维护的。所以组名必须和你 IdP 里的组名一致。

### 2.3 配置网关共享密钥（静态 header）

```
X-Portico-Gateway-Secret: <第 1 步生成的那个值>
```

**这个头必须注入到每一个请求上，不只是 `tools/call`。** D-33 之后，Portico 的 HTTP 层在
协议处理之前校验它，`initialize`、`tools/list`、`GET`（SSE）一视同仁，没带就是 401。
`[未验证]` 需在 Obot 上确认：把静态 header 配在 MCP Server 上时，它对握手与列表请求同样生效。

**为什么必须有这个头**：`[源码]` Obot 的 `pkg/mcp/attribution` 包里只有 `Strip`（剥掉客户端
自带的同名头）和 `ForCaller`（从已验签的 caller 派生），**没有任何 HMAC 或签名**。
`X-Obot-*` 是明文 HTTP 头。谁能让请求打到适配器的 8099 端口，谁就能伪造
`X-Obot-User-Id: 管理员`。

共享密钥只是纵深防御，**真正的边界是网络隔离**：

- 适配器监听在只有 Obot 可访问的网段 / NetworkPolicy
- 不要给 8099 做公网端口映射
- 有条件时上 mTLS

对应能力契约里的 `actor_propagation.bypass_protection` 字段——它在 schema 里是强制的，
写不出答案的适配器不得发布。

### 2.4 网络与请求头的额外约束

| 约束 | 原因 |
|---|---|
| 归属头与密钥头**不得重复** | Node 会把同名头用 `", "` 合并。Portico 在 `rawHeaders` 层检测重复并返回 400（D-30）；经合并后的值无法判断哪个是真的 |
| 单个受关注头 ≤ 2048 字符 | 超长直接 `Unauthorized`（D-31），且这项检查先于密钥比对 |
| 归属头不得含 CR/LF | CSV 解析会拒绝（D-29）。HTTP 本身也不允许，正常不会遇到 |
| 组列表用单行 CSV | 引号内的换行可以，引号外的不行 |

## 3. 验证接得对不对

### 3.1 协议级冒烟（不需要 Obot）

见第 1 节的 `pnpm smoke:mcp`。

### 3.2 取证：看清 Obot 到底注入了什么

```bash
PORTICO_GATEWAY_SECRET=... PORTICO_HOST=127.0.0.1 PORTICO_PORT=8099 \
  node scripts/mcp-forensics.ts
```

每个请求会在 stderr 打一行：

```
ATTRIBUTION {"x-obot-user-id":"U-1001","x-obot-idp-groups":"portico-sales-south","_gateway_secret":"ok","_method":"POST","_path":"/mcp","_ts":"19:13:31"}
```

只记头名与值、密钥只记 `absent` / `ok` / `wrong` 三态，**不记密钥的值**。
重复的头会多一个 `<name>__count` 字段。

### 3.3 接入 Obot 后要补的验证（`[未验证]`）

| 项 | 怎么看 |
|---|---|
| P01 双员工隔离 | 用两个 IdP 账号登录同一个 Obot，调同一工具，看返回区域 |
| P04 归属头真实性 | 用 3.2 的取证入口，确认 `x-obot-user-id` 与登录账号一致 |
| P06 绕过网关 | 找到适配器地址直接 POST，不带密钥头，应被 401 拒绝 |
| P02 Profile 叠加 | 给同一用户勾多个 Profile，确认有效工具集没有意外放宽 |

## 4. 容器化

`docs/deploy/Dockerfile` 是 Node 24 版（原先的 Python 镜像已随 `poc/` 删除）。
它把仓库的 `specs/` 与 `packages/`、`examples/`、`scripts/` 一起拷进镜像，因为
契约 schema 是按仓库相对路径读取的。

```bash
docker build -f docs/deploy/Dockerfile -t portico:dev .
docker run --rm -p 127.0.0.1:8099:8099 -e PORTICO_GATEWAY_SECRET=... portico:dev
```

镜像内默认 `PORTICO_HOST=0.0.0.0`（容器里必须监听外部接口），所以**端口映射要绑到
`127.0.0.1`**，不要把 8099 暴露到宿主机的公网接口。

镜像已在 CI 的 `Docker image` job 中实测（2026-12-01 起每次 push 都跑）：`docker build` → 以 `-p 127.0.0.1:8099:8099` 启动 → 健康检查 healthy → 不带密钥 `POST /mcp` 返回 401 → 带密钥完成 initialize。
`.dockerignore` 排除了宿主机的 `node_modules`，否则会覆盖容器内的安装结果。
CI 只验证到 initialize；带身份的 `tools/call` 由 `pnpm smoke:mcp` 覆盖，它不在容器内运行。

## 4.0 认证模式

**全部环境变量及说明见仓库根目录的 `.env.example`**（复制为 `.env` 后按需填写）。

用 `PORTICO_AUTH_MODE` 选择一种认证模式，一次只能启用一种。详见 `docs/Portico-认证设计-2026-12-01.md`。

| 模式 | 用途 | 需要的配置 |
|---|---|---|
| `obot` | 前面有 Obot 网关 | `PORTICO_GATEWAY_SECRET`（至少 16 位） |
| `dev-token` | 本地开发和演示，**生产环境下拒绝启动** | `PORTICO_DEV_TOKENS` |
| `assertion` | 钉钉 / 企业微信机器人签发的身份断言（ES256 或 EdDSA，头部 `typ` 为 `portico-caller+jwt`，有效期不超过 10 分钟） | `PORTICO_ASSERTION_ISSUER`、`PORTICO_ASSERTION_AUDIENCE`、`PORTICO_ASSERTION_PUBLIC_KEYS`（JWKS，**只放公钥**） |

没设 `PORTICO_AUTH_MODE`、但设了 `PORTICO_GATEWAY_SECRET` 时，按 `obot` 模式运行，现有部署不用改配置。两项都没设时拒绝启动。

本地用 dev-token 模式启动的示例：
```powershell
$env:PORTICO_AUTH_MODE="dev-token"
$env:PORTICO_DEV_TOKENS='{"dev-token-south-000001":{"sub":"U-1001","name":"华南销售","groups":["portico-sales-south"]}}'
node --env-file-if-exists=.env scripts/mcp-server.ts
```
调用时带上 `Authorization: Bearer dev-token-south-000001`。这个模式只认令牌，请求里的 `x-obot-*` 头会被忽略。

## 4.1 数据库与升级顺序

审计与幂等记录写入 PostgreSQL（设计见 `docs/Portico-持久化设计-2026-11-30.md`）。

- **配置**：
  - `PORTICO_DATABASE_URL` 指向专用库；不设置时使用内存实现，进程退出后审计全部丢失，启动时会打印警告。
  - `PORTICO_ENV=production` 时，缺少连接串或连接账号是超级用户，都会拒绝启动。
- **迁移**：
  - 运行 `pnpm db:migrate`。迁移幂等，可以重复执行。
  - 运行时**不会**自动迁移。
  - 数据库版本落后于代码时，进程拒绝启动并提示运行迁移；数据库版本**高于**代码时，同样拒绝启动。
- **升级顺序必须是：先迁移，再升级代码。**
  1. 用新版本的 `db:migrate` 把数据库升到新版本；
  2. 再滚动替换应用进程。

  **例外：从 0002 及更早的版本升级到 0003 及以上时**，必须分三步：
  1. 先发布包含兼容补丁 `c79a53d` 的版本（它遇到未知的幂等状态时会拒绝执行），并确认所有实例都已替换；
  2. 再执行 `db:migrate`，应用 0003/0004；
  3. 最后发布其余代码。
  这样做是因为旧版本读到 `resolved_executed` 状态时会无限递归。0004 已对这种情况做了数据层兜底，但仍然要按这个顺序升级。
  
  因此每个迁移都必须兼容上一个版本的代码，只做加列、加表、加约束这类向后兼容的变更。需要删列或改语义时，拆成两次发布完成。
- **回滚代码**：数据库已经升到新版本后，旧代码会拒绝启动。所以回滚代码前，要么同时回退数据库（需要人工处理），要么只做前滚修复。
- **uncertain 记录**：写操作超时后结果未知，这类记录不会被自动清理，需要人工核对（核对工具排在 M1）。
- **生产环境的数据库角色**：见 `packages/store-postgres/sql/roles.sql`，四个角色：`portico_owner`（迁移）、`portico_app`（Runtime 与 im-bot）、`portico_maint`（清理、人工核对、Console 角色的授予与撤销）、`portico_console`（Console 与策略命令）。**先 `pnpm db:migrate` 再执行 roles.sql**，执行时要传 `-v app_password=... -v maint_password=... -v console_password=...`。之后新增的迁移会在角色已存在时自行授权。属主检查覆盖本 schema 下的所有表、schema 本身和所有函数。已在 CI 的一次性 Postgres 容器里实测（`PORTICO_ROLE_TESTS=1`，9 项）：`portico_app` 能写审计，不能 UPDATE/DELETE/DDL，也不能调用 purge，并且不是任何表的属主；`portico_maint` 能调用 purge，不能 DDL。生产环境下，运行时账号如果是表属主，进程会拒绝启动。
- **运维命令**：
  - `pnpm db:purge`：按 `PORTICO_AUDIT_RETENTION_DAYS`（默认 180 天）清理，由 cron 或 systemd timer 调度。
  - `pnpm db:uncertain list|check|resolve`：人工核对结果未知的写操作。`check` 在有超期记录时返回退出码 2，可以接监控。
  - `resolve` 必须带 `--by` 和 `--note`，执行时会同时写一条审计。
- **换行符**：仓库强制 `*.sql` 使用 LF。如果你在加这条规则之前已用 CRLF 克隆了仓库，`git status` 可能会显示迁移文件有改动（只是换行不同），执行一次 `git checkout -- packages/store-postgres/migrations/` 即可。迁移的 checksum 不受换行影响。

## 4.2 企业微信机器人（`pnpm bot:serve`）

链路：企业微信回调 → 机器人（验签解密、查身份目录、签断言）→ Portico（`assertion` 模式）→ 大模型 → 机器人把结果主动推回员工。

1. **生成签名密钥**：`pnpm bot:keygen`。私钥写入 `.env` 的 `PORTICO_BOT_SIGNING_KEY`，公钥写入 `PORTICO_ASSERTION_PUBLIC_KEYS`，两者都**不打印到屏幕**。如果 `.env` 里已经有这两项，命令会拒绝覆盖；确实要换新密钥时加 `--force`。机器人和 Portico 分开部署时，私钥只放在机器人那台机器上，Portico 那边只配公钥。
2. **Portico 端**：`PORTICO_AUTH_MODE=assertion`，再配 `PORTICO_ASSERTION_ISSUER` / `PORTICO_ASSERTION_AUDIENCE`，与机器人用同一组值。然后 `pnpm mcp:serve`（会读取 `.env`）。
3. **机器人端**：配好 `PORTICO_WECOM_*`（5 项）、`PORTICO_BOT_PORTICO_URL`、`PORTICO_LLM_*`，再配身份目录：code 模式配 `PORTICO_BOT_DIRECTORY`（静态表）；db 模式（§4.4）配 `PORTICO_DATABASE_URL`，并且**不能**再配 `PORTICO_BOT_DIRECTORY`。然后 `pnpm bot:serve`。默认监听 `127.0.0.1:8100`，回调路径 `/wecom/callback`，健康检查 `/healthz`。缺任何一项都会以退出码 1 结束，报错里只给变量名。
4. **企业微信后台**：
   - 自建应用的**可见范围**要包含参与试点的员工。不在范围内的员工发不了消息，机器人也推不过去（接口会报 invaliduser）。
   - "接收消息"里的 URL 填公网 HTTPS 地址，通过反向代理或隧道转发到上一步的回调路径；Token 和 EncodingAESKey 要与 `.env` 一致。点保存时企业微信会立即发 GET 验证，机器人必须已经在运行。
   - 如果主动发消息报 60020，就把服务器的出口 IP 加进应用的"企业可信 IP"。出口 IP 必须固定，开发机的出口 IP 会变化，不适合正式部署。
5. **已知限制（试点阶段）**：
   - 待确认的写操作只保存在内存里，重启后全部作废，员工需要重新发起。
   - code 模式下身份目录是静态表，员工离职、调岗都要手动改表；db 模式下改由 Console 管理，10 秒内生效。
   - 只能单实例运行：防重放、消息去重、待确认操作都是进程内状态。
   - **确认写操作时，员工先收到一条完整内容的文本消息，再收到只带操作名和校验码的卡片**。完整内容超过一条消息的上限（2048 字节）时，机器人不会发起确认，会请员工把内容拆小——卡片字段有字数上限，放参数就会被截断。
   - **restricted 级别的结果不进大模型**：机器人把原始结果直接发给员工（标"受限数据，未经过 AI"），模型只知道"已单独发送"。public / internal / confidential 级别的结果**会**发给大模型服务；用外部 SaaS（如 DeepSeek）前，需要业务和合规方书面确认这几个级别可以外发。

## 4.3 Console（`pnpm console:serve`）

1. 运行 `pnpm db:migrate`，把库升级到最新版本（当前是 7）。库升级后，**连着数据库**的旧版本进程（Runtime；db 模式的 im-bot；Console）重启时会因为库版本比代码新而拒绝启动，所以要和升级代码放在同一个维护窗口里做。code 模式的 im-bot 不连库，不受影响。
2. 授予角色：`pnpm console:grant <工号> auditor`。Console 页面上没有授权入口，角色只能在服务器上用这个命令授予。生产环境用 `portico_maint` 账号的连接串执行这条命令（`portico_console` 账号没有写 Console 角色的权限）。
3. 启动：`pnpm console:serve`。默认监听 `127.0.0.1:8200`，浏览器访问地址默认是 `http://localhost:8200`。
4. 登录：运行 `pnpm console:login-link <工号>`，会打印一个 5 分钟内有效、只能用一次的链接。打开链接后要再点一下"登录"按钮。
5. 需要从别的机器访问时：
   - 通过**内网**反向代理提供 HTTPS，并把 `PORTICO_CONSOLE_PUBLIC_URL` 设成浏览器里实际访问的 `https://` 地址。Console 会按这个地址校验 Host 和 Origin，不一致的请求一律拒绝。
   - **不要和机器人回调共用公网入口。**
6. 生产环境（`PORTICO_ENV=production`）默认关闭一次性登录链接。确实需要时设 `PORTICO_CONSOLE_ALLOW_LOGIN_LINK=1`，用完再关掉。
7. 员工、组与权限矩阵、能力停用、授权模拟、版本回滚这几个页面需要 `admin` 角色，并且要先切换到 db 模式（§4.4）。所有改动都要先预览，确认后才写入，Runtime 和机器人会在 10 秒内生效。如果在你编辑期间有别人改过，保存会被拒绝，请重新打开页面再改。

## 4.4 员工与权限改由数据库管理（`PORTICO_POLICY_SOURCE=db`）

默认是 `code`：组权限写在代码里，机器人的员工表写在 `.env` 的 `PORTICO_BOT_DIRECTORY` 里。改成 `db` 后，这些都以数据库为准，停用员工、把人移出组、停用能力都会在 **10 秒内**生效。

1. 执行 `pnpm db:migrate`，把库升级到 6。（库升级后，旧版本的进程重启时会拒绝启动，所以要和升级代码放在同一个维护窗口里做。）
2. 准备策略文件，格式参考 `examples/mock-legacy/policy.demo.json`：每个员工要填工号、姓名、所属组，以及 `accounts.wecom`（企业微信 userid）。然后执行 `pnpm console:import <文件>` 先预览，确认无误后加 `--apply` 再执行一次。这个命令只能用于首次导入。
3. 在 Runtime 和 im-bot 的环境变量里都设置 `PORTICO_POLICY_SOURCE=db`。im-bot 还需要 `PORTICO_DATABASE_URL`，并且**删掉** `PORTICO_BOT_DIRECTORY`，否则启动时会报错。
4. 重启两个服务。日志里应能看到 `策略来源：数据库（db，版本 N）`。
5. 日常操作：
   - 停用或恢复员工：`pnpm console:subject <工号> disable` / `pnpm console:subject <工号> enable`
   - 停用或恢复能力：`pnpm console:capability <能力ID> disable <原因>` / `pnpm console:capability <能力ID> enable`
   - 查看当前策略：`pnpm console:export`
   - 绑定或解绑员工的平台账号：`pnpm console:account <工号> wecom|dingtalk <userid>`（userid 写 `-` 表示解绑）。页面上不能改，见 §4.5

   每次改动都会留下快照，并写入 Console 操作记录。

**注意**：db 模式下，机器人签发的断言里带的组会被忽略，组成员关系只认数据库。员工在库里不存在，或者已被停用，所有调用都会被拒绝。

## 5. 已知的坑

| 坑 | 说明 |
|---|---|
| `injectObotHeaders` 在 vMCP 层是**并集** `[源码]` | `pkg/mcp/vmcp.go` 用 `map[ObotHeader]struct{}` 聚合各组件的头。聚合后某些组件会收到本来没要求的头——适配器不能假设"收到了这个头就说明我真的需要它" |
| 组件网关会复用连接 JWT | `[源码]` 注释写明 connection 的 JWT 可能属于早先的请求，因此内部复合网关只转发"本次请求选中的值"，不做重新派生 |
| 未启用 auth 时归属头为空 | 评测模式（无认证）下没有 caller，`ForCaller` 返回空，适配器会 fail-closed 拒绝。这是预期行为 |
| 只配 `X-Obot-User-Id` 不够 | 权限与数据范围来自组。只配 user id 会导致 actor 无任何权限，能力全部不可见 |
| 静态 header 只加在 `tools/call` 上 | D-33 之后会 401。见 2.3 |

## 6. 下一步

1. 装上 Docker（或用 WSL2 里的 Docker），把 Obot 真正跑起来
2. 按本手册注册适配器，补测 3.3 的四项
3. 把 `examples/mock-legacy/src/erp.ts` 换成真实 ERP 的 REST 调用——契约与鉴权链不用改

## 4.5 单实例与策略来源（第 10 轮复核补充）

- **只能单实例运行**：机器人的防重放、消息去重、待确认操作，Console 的修改草稿和登录限速，都是进程内状态。多实例部署会让这些检查失效或互相看不见。
- **容器镜像**（`docs/deploy/Dockerfile`）默认启动 Runtime。同一个镜像也装好了机器人和 Console 的依赖，换启动命令即可：`node scripts/im-bot.ts`、`node packages/console/src/main.ts`（见 Dockerfile 开头的注释）。CI 会检查镜像里这两个包能加载。
- **Runtime 和机器人的策略来源必须一致**：一边是 db、一边是 code 时，Console 里的改动只对 db 那边生效。db 模式下两者每 10 秒向 `policy_consumers` 写一次心跳；Console 页面顶部会显示状态：60 秒内没有 db 模式的 Runtime 心跳，或者有进程在新版本写入 30 秒后还停在旧版本，就会给出警告。切换时两边一起改、一起重启。
- **obot 模式 + db 模式**：obot 模式下调用人的工号取自 Obot 的用户 ID（`x-obot-user-id`），所以 `subjects` 里的工号要填 Obot 用户 ID，否则所有调用都会因"未登记"被拒绝。
- **员工绑定的平台账号不能在 Console 页面上修改**：页面上改成另一个人的 userid，那个人就能以这名员工的身份使用机器人。新增员工时可以填账号；已有员工要改绑或解绑，只能在服务器上执行 `pnpm console:account <工号> wecom <userid>`（userid 写 `-` 表示解绑），操作会写进 `policy.account_update`。回滚到旧快照会恢复当时的账号，回滚预览里会列出这些变化。
- **机器人连接 Portico 必须用 https**（本机 `127.0.0.1` / `localhost` 除外）：调用人断言在有效期内可以重放，不能明文传输。确实在隔离内网里要用 http 时，设置 `PORTICO_BOT_ALLOW_INSECURE_PORTICO_URL=1`。

## 4.6 不接企业微信，在终端里直接测试（`pnpm chat`）

除了企业微信那一层（回调加解密、主动发消息、卡片），链路和机器人完全相同：签断言 → Portico（真实的权限、停用名单、审计）→ 大模型（**真实调用**）。用的是 mock 订单和客户数据。只用于开发和测试，`PORTICO_ENV=production` 时拒绝启动。

**一次性准备**

1. 生成签名密钥：`pnpm bot:keygen`。私钥写进 `.env` 的 `PORTICO_BOT_SIGNING_KEY`，公钥写进 `PORTICO_ASSERTION_PUBLIC_KEYS`，都不打印。
2. 在 `.env` 里加上这三行（值可以照抄）：

   ```
   PORTICO_AUTH_MODE=assertion
   PORTICO_ASSERTION_ISSUER=https://bot.portico.local
   PORTICO_ASSERTION_AUDIENCE=portico
   ```

3. `.env` 里已有 `PORTICO_LLM_BASE_URL` / `PORTICO_LLM_MODEL` / `PORTICO_LLM_API_KEY` 即可，不需要任何 `PORTICO_WECOM_*`。

**两种身份来源，任选其一**

- **code 模式（最简单）**：不用导入，身份和组在命令里给。组决定能做什么，示例组见 `buildGroupPolicies()`：`portico-sales-south`（华南）、`portico-sales-north`（华北）、`portico-readonly`（只读）。
- **db 模式（能测停用、Console）**：先 `pnpm console:import examples/mock-legacy/policy.demo.json --apply` 导入示例员工（U-1001 华南、U-1002 华北、U-1003 只读），再在 `.env` 里加 `PORTICO_POLICY_SOURCE=db`。组以库为准，命令里只写工号。

**运行**

- 终端一：`pnpm mcp:serve`。日志里应看到"审计与幂等落点：PostgreSQL"，db 模式下还有"策略来源：数据库"。
- 终端二：
  - code 模式：`pnpm chat U-1001 portico-sales-south`
  - db 模式：`pnpm chat U-1001`

然后像员工一样提问。命令：`/as <工号> [组]` 换人，`/tools` 看工具，`/verbose` 看每次工具调用与 token 用量，`/quit` 退出。每个问题单独一轮，不带上一轮的对话历史，与机器人一样。

**建议的测试**

| 输入 | 预期 |
|---|---|
| `查一下 11 月 1 日到 22 日华南的订单` | 返回华南的订单 |
| `查一下 11 月华北的订单`（仍是 U-1001） | 被拒，模型说明没有华北的权限 |
| `/as U-1002 portico-sales-north`，再查华北 | 返回华北的订单 |
| `给客户 C-1001 加一条备注：下周回访，版本号 3` | 先打印完整内容和校验码，输入"确认"才执行；直接回车就取消 |
| 同一句再来一次并确认 | 失败，提示客户记录已被修改（版本号变了），不会重复写入 |
| `/as U-1003 portico-readonly`，再让它写备注 | 被拒，只读身份看不到写工具 |
| db 模式：另开终端 `pnpm console:subject U-1001 disable`，10 秒后再提问 | 被拒（员工已停用）；`enable` 后恢复 |

所有调用都写进审计，可以用 Console（§4.3）或者直接查 `audit_events` 核对。断言里的 `src_platform` 记为 `cli`，`src_userid` 记为当前的操作系统用户名，不会冒充企业微信。

**常见问题**

- "连不上 Portico"：终端一的 `pnpm mcp:serve` 没在运行。
- 401：`PORTICO_AUTH_MODE` 不是 `assertion`，或者 ISSUER / AUDIENCE 两边不一致。两边读的是同一个 `.env`，改完要重启 `mcp:serve`。
- 模型没调用工具、直接回答：多半是问题没说清日期范围或区域，换个说法；`/verbose` 能看到模型实际选了什么工具、传了什么参数。

## 4.7 接入客服平台（首个真实模块，`kf.hospital.search`）

设计见 [首个真实模块](../Portico-首个真实模块-平台管理API-2026-12-24.md)。两边各有一份代码：Portico 这边是 `packages/adapter-kf`，客服平台那边是 `platform_management_api` 仓库 `feature/portico-adapter` 分支上的 `portico/` 目录（README 在 `portico/README.md`）。

1. **生成密钥**（Portico 这台）：`pnpm delegation:keygen`。私钥直接写进 `.env` 的 `PORTICO_DELEGATION_SIGNING_KEY`，不打印；终端会打印一行 `PORTICO_PUBLIC_KEYS=...`，这是公钥。
2. **配置客服平台**：把上一步那一行原样加到客服平台进程的环境变量里，重启。启动日志里应当有 `[portico] Portico 接口已启用，公钥 <kid>`。**不要**写进它的配置文件，统一走环境变量。
3. **配置 Portico**：`.env` 里设 `PORTICO_KF_BASE_URL`（客服平台地址）。不是本机地址时必须是 https。重启 `pnpm mcp:serve`，启动日志应当有 `[配置] 客服平台：已接入 <地址>/portico/v1/kf.hospital.search`。配了地址没配私钥会直接退出。
4. **授权**：
   - code 模式：示例组 `portico-kf-hospital` 只有 `kf.hospital.read`。终端测试：`pnpm chat <10 位工号> portico-kf-hospital`，问"我负责哪些医院"。
   - db 模式：在 Console 新建一个组，勾 `kf.hospital.read`，**不用填数据维度**（能力页上这个能力的数据范围是"由源系统决定"）。员工的工号必须是客服平台的 10 位 `JobNumber`，不补零。Console 进程也要设 `PORTICO_KF_BASE_URL`，否则 Console 里看不到这个能力。
5. **看哪些医院**完全由客服平台按工号决定：业务员看自己负责的、客服看本省、管理员看全部。客服平台里没有这个工号、账号停用、或者既不是业务员也不是客服的员工，会收到明确的拒绝（`FORBIDDEN`），不会看到全部医院。

轮换密钥：先把新公钥**加进**客服平台的 `PORTICO_PUBLIC_KEYS`（`keys` 数组里两把并存）并重启，再 `pnpm delegation:keygen <新 kid> --force` 换 Portico 的私钥、重启 Portico，确认正常后从客服平台删掉旧公钥。

排查：员工看到"客服平台拒绝了 Portico 的委托令牌"（`TOKEN_INVALID`）是对接配置问题，不是员工权限问题——对一下两边的公钥 kid、`PORTICO_KF_AUDIENCE` 与客服平台的 `PORTICO_AUDIENCE`、两台机器的时钟（允许 5 秒偏差）。客服平台日志里每个请求一行 `[portico] ... trace=<trace_id> sub=<工号> outcome=<结果>`，trace_id 与 Portico 审计里的一致。
