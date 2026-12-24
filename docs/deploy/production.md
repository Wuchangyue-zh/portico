# Portico 生产部署步骤（单机）

- 状态：**按代码和现有部署手册整理，尚未在真实服务器上走过一遍**。第一次部署时请边做边记，把与实际不符的地方改回这里。
- 适用：试点规模（几十人以内），一台 Linux 服务器，单实例。多实例的限制见 [部署手册 §4.5](README.md)。
- 本文只写 Portico 自己的部署。接哪个旧系统、旧系统那边怎么配，见各模块的设计文档和 [部署手册 §4.7](README.md)。
- 所有尖括号里的值（`<域名>`、`<口令>` 等）都要换成你们自己的；**不要把真实的地址、口令写回这个公开仓库**。

## 0. 架构与端口

```
员工（企业微信）
   │  HTTPS 回调
   ▼
反向代理（443，唯一对公网开放的端口）
   ├─ https://<机器人域名>/wecom/callback ──► im-bot      127.0.0.1:8100
   └─ https://<Console 域名>/  （只对内网）  ──► Console     127.0.0.1:8200
                                                  │
im-bot ──► Runtime（MCP）127.0.0.1:8099 ◄─────────┘ 共用 PostgreSQL
   │            │
   │            └──► 旧系统薄接口（HTTPS，委托令牌）
   └──► 大模型 API（HTTPS）
```

- **Runtime 不对外**：只有本机的 im-bot 访问它。
- **Console 只对内网**：放在内网域名或 VPN 后面，不要和机器人回调共用公网入口。
- 三个进程用同一个镜像，各自一个环境变量文件，只放自己需要的凭据（§3）。

## 1. 准备清单

| 项 | 要求 | 用途 |
|---|---|---|
| 服务器 | Linux x86_64，2 核 4 GB 起，Docker 24+ 与 docker compose | 运行三个进程 |
| PostgreSQL | 18.x，专用库 `portico`；能拿到一个超级用户（只在建库、迁移、建角色时用） | 审计、幂等、员工与策略 |
| 机器人域名 | 公网可解析，有 HTTPS 证书 | 企业微信回调 |
| Console 域名 | 内网可解析，有 HTTPS 证书 | 管理员访问 Console |
| 出站网络 | 能访问企业微信 API、大模型 API、旧系统薄接口 | — |
| 服务器出口 IP | 固定的公网出口 IP | 企业微信"企业可信 IP"要填它 |

出口 IP 不固定（例如走动态 NAT）时，企业微信接口会报 60020，要先和网络管理员确定固定出口。

## 2. 构建镜像

在构建机上（仓库根目录）：

```bash
docker build -f docs/deploy/Dockerfile -t portico:<版本号> .
```

推到你们的镜像仓库，或者导出后拷到服务器：`docker save portico:<版本号> | gzip > portico.tar.gz`、`docker load < portico.tar.gz`。

版本号建议用 git 提交号，回滚时一眼能对上代码。

## 3. 数据库

以下命令在服务器上执行。`<SUPER_DSN>` 是超级用户的连接串，**只在这一节使用**，用完不要留在任何文件里。

1. **建库**：`CREATE DATABASE portico;`
2. **迁移**（建表）：

   ```bash
   docker run --rm --network host -e PORTICO_DATABASE_URL='<SUPER_DSN>' portico:<版本号> \
     node packages/store-postgres/src/cli-migrate.ts
   ```

3. **建角色并授权**（必须在迁移之后）：

   ```bash
   docker run --rm --network host -v "$PWD/roles.sql:/roles.sql:ro" postgres:18 \
     psql '<SUPER_DSN>' -v schema=portico \
       -v app_password='<APP口令>' -v maint_password='<MAINT口令>' -v console_password='<CONSOLE口令>' \
       -f /roles.sql
   ```

   `roles.sql` 从镜像或仓库的 `packages/store-postgres/sql/roles.sql` 取。三个口令各不相同，用口令管理器生成（20 位以上），不要出现在 shell 历史里（可以先 `read -s` 读进变量）。

4. **得到三个连接串**，后面分别放进不同的环境变量文件：

   | 账号 | 给谁用 | 能做什么 |
   |---|---|---|
   | `portico_app` | Runtime、im-bot | 写审计（只能追加）、读写幂等记录、读策略 |
   | `portico_console` | Console 与策略命令 | 读审计、改员工与权限、写操作记录 |
   | `portico_maint` | 运维命令 | 审计清理、人工核对、授予/撤销 Console 角色 |

   连接串格式：`postgres://portico_app:<APP口令>@<数据库主机>:5432/portico`。

5. **以后升级**：始终先用新版本镜像跑迁移，再换进程（[部署手册 §4.1](README.md)）。迁移用超级用户或表的属主执行，不要用上面三个账号。

## 4. 密钥

在一台可信的机器上生成，**不要在服务器的共享目录里生成**。两个命令都会把私钥写进当前目录的 `.env`、不打印，所以先进一个空的临时目录：

```bash
mkdir -m 700 /tmp/portico-keys && cd /tmp/portico-keys
docker run --rm --user "$(id -u):$(id -g)" -v "$PWD:/work" -w /work portico:<版本号> node /app/scripts/bot-keygen.ts bot-<日期>
docker run --rm --user "$(id -u):$(id -g)" -v "$PWD:/work" -w /work portico:<版本号> node /app/scripts/delegation-keygen.ts portico-<日期>
```

得到：

| 变量 | 是什么 | 放到哪里 |
|---|---|---|
| `PORTICO_BOT_SIGNING_KEY` | 机器人签断言的私钥 | **只放** `bot.env` |
| `PORTICO_ASSERTION_PUBLIC_KEYS` | 上面私钥对应的公钥 | `runtime.env` |
| `PORTICO_DELEGATION_SIGNING_KEY` | Portico 签委托令牌的私钥 | **只放** `runtime.env` |
| `PORTICO_PUBLIC_KEYS=...`（第二个命令打印的那一行） | 委托令牌公钥 | 旧系统的环境变量 |

（`--user` 让容器以你的身份写 `.env`，否则镜像里的 portico 用户写不进这个 700 的目录。）

拷完后删除临时目录：`cd / && rm -rf /tmp/portico-keys`。

## 5. 环境变量文件

放在服务器的 `/etc/portico/`，属主 root、权限 600：`install -d -m 700 /etc/portico`。

**`/etc/portico/runtime.env`**

```ini
PORTICO_ENV=production
PORTICO_ORG_ID=<组织ID>
PORTICO_HOST=127.0.0.1
PORTICO_PORT=8099
PORTICO_DATABASE_URL=postgres://portico_app:<APP口令>@<数据库主机>:5432/portico
PORTICO_POLICY_SOURCE=db
PORTICO_AUTH_MODE=assertion
PORTICO_ASSERTION_ISSUER=https://<机器人域名>
PORTICO_ASSERTION_AUDIENCE=portico
PORTICO_ASSERTION_PUBLIC_KEYS=<§4 的机器人公钥>
# 接旧系统时（见各模块文档）
PORTICO_KF_BASE_URL=https://<旧系统地址>
PORTICO_DELEGATION_SIGNING_KEY=<§4 的委托私钥>
```

**`/etc/portico/bot.env`**

```ini
PORTICO_ENV=production
PORTICO_ORG_ID=<组织ID>
PORTICO_BOT_HOST=127.0.0.1
PORTICO_BOT_PORT=8100
PORTICO_BOT_PORTICO_URL=http://127.0.0.1:8099/mcp
PORTICO_DATABASE_URL=postgres://portico_app:<APP口令>@<数据库主机>:5432/portico
PORTICO_POLICY_SOURCE=db
PORTICO_ASSERTION_ISSUER=https://<机器人域名>
PORTICO_ASSERTION_AUDIENCE=portico
PORTICO_BOT_SIGNING_KEY=<§4 的机器人私钥>
PORTICO_WECOM_CORP_ID=<企业ID>
PORTICO_WECOM_AGENT_ID=<应用AgentId>
PORTICO_WECOM_AGENT_SECRET=<应用Secret>
PORTICO_WECOM_CALLBACK_TOKEN=<回调Token>
PORTICO_WECOM_ENCODING_AES_KEY=<43位EncodingAESKey>
PORTICO_LLM_BASE_URL=<大模型地址>
PORTICO_LLM_MODEL=<模型名>
PORTICO_LLM_API_KEY=<大模型密钥>
```

**`/etc/portico/console.env`**

```ini
PORTICO_ENV=production
PORTICO_ORG_ID=<组织ID>
PORTICO_CONSOLE_HOST=127.0.0.1
PORTICO_CONSOLE_PORT=8200
PORTICO_CONSOLE_PUBLIC_URL=https://<Console 域名>
PORTICO_DATABASE_URL=postgres://portico_console:<CONSOLE口令>@<数据库主机>:5432/portico
# 生产环境默认关闭一次性登录链接；扫码登录（C4）还没做，试点期间只能先打开它
PORTICO_CONSOLE_ALLOW_LOGIN_LINK=1
# 与 Runtime 一致，Console 的能力目录才会列出该能力（只需要地址，不要放委托私钥）
PORTICO_KF_BASE_URL=https://<旧系统地址>
```

**`/etc/portico/maint.env`**（只给运维命令用，平时不加载）

```ini
PORTICO_ENV=production
PORTICO_ORG_ID=<组织ID>
PORTICO_DATABASE_URL=postgres://portico_maint:<MAINT口令>@<数据库主机>:5432/portico
```

要点：
- 每个文件只放自己的凭据：Console 拿不到任何私钥；Runtime 拿不到企业微信和大模型的凭据；机器人拿不到委托私钥。
- 三个进程的 `PORTICO_POLICY_SOURCE` 必须一致（都 `db`），否则 Console 的改动只对一部分进程生效。
- 机器人和 Runtime 的 `ASSERTION_ISSUER` / `AUDIENCE` 必须完全一致。

## 6. docker compose

`/opt/portico/compose.yaml`：

```yaml
x-common: &common
  image: portico:<版本号>
  network_mode: host        # 三个进程都只监听 127.0.0.1，互相按 127.0.0.1 访问
  restart: unless-stopped
  read_only: true
  tmpfs: [/tmp]
  logging:
    driver: json-file
    options: { max-size: "50m", max-file: "10" }

services:
  runtime:
    <<: *common
    env_file: /etc/portico/runtime.env
    command: ["node", "scripts/mcp-server.ts"]

  bot:
    <<: *common
    env_file: /etc/portico/bot.env
    command: ["node", "scripts/im-bot.ts"]
    depends_on: [runtime]
    healthcheck:
      test: ["CMD", "node", "-e", "fetch('http://127.0.0.1:8100/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
      interval: 30s
      timeout: 3s
      retries: 3

  console:
    <<: *common
    env_file: /etc/portico/console.env
    command: ["node", "packages/console/src/main.ts"]
    healthcheck:
      test: ["CMD", "node", "-e", "fetch('http://127.0.0.1:8200/').then(r=>process.exit(r.status<500?0:1)).catch(()=>process.exit(1))"]
      interval: 30s
      timeout: 3s
      retries: 3
```

- 镜像自带的健康检查查的是 8099（Runtime）。用 host 网络时，bot 和 console 容器会误用它，所以上面给这两个服务各自覆盖了健康检查。
- `read_only: true` 后进程不能往镜像里写文件；Portico 的进程本来就只写数据库和标准输出。若实际运行发现需要写某个目录，把那个目录加进 `tmpfs`，并回来改这一节。

## 7. 反向代理（以 Caddy 为例）

```
<机器人域名> {
    handle /wecom/callback { reverse_proxy 127.0.0.1:8100 }
    handle /healthz        { reverse_proxy 127.0.0.1:8100 }
    handle                 { respond 404 }
}

<Console 域名> {
    @outside not remote_ip <内网网段>
    respond @outside 403
    reverse_proxy 127.0.0.1:8200
}
```

- 机器人域名上**只放行回调和健康检查**，其他路径一律 404。
- Console 只允许内网网段访问。Console 自己会校验 Host 和 Origin，所以 `PORTICO_CONSOLE_PUBLIC_URL` 必须和浏览器地址栏里的完全一致。
- 用 Nginx 也一样：两个 server 块，回调只代理那两个 location。

## 8. 首次启动与初始化

按顺序做，每一步看到预期结果再做下一步。

1. **导入员工与权限**（只能做一次）：准备策略文件（格式见 `examples/mock-legacy/policy.demo.json`：工号、姓名、组、企业微信 userid；组里勾能力），然后：

   ```bash
   cd /opt/portico
   docker run --rm --network host --env-file /etc/portico/console.env -v "$PWD/policy.json:/policy.json:ro" \
     portico:<版本号> node packages/console/src/cli.ts import /policy.json          # 先看预览
   docker run --rm --network host --env-file /etc/portico/console.env -v "$PWD/policy.json:/policy.json:ro" \
     portico:<版本号> node packages/console/src/cli.ts import /policy.json --apply  # 确认后写入
   ```

   导入后把 `policy.json` 移出服务器或删掉：里面有员工名单。

2. **启动 Runtime**：`docker compose up -d runtime`，`docker compose logs runtime` 应当看到：
   - `[配置] 审计与幂等落点：PostgreSQL`
   - `[配置] 策略来源：数据库（db，版本 N）`
   - 接了旧系统时：`[配置] 客服平台：已接入 https://…`
   - **不应当**出现"超级用户""属主"警告。出现了说明连接串用错了账号。

3. **启动机器人**：`docker compose up -d bot`，`curl -s https://<机器人域名>/healthz` 应当返回成功。

4. **企业微信后台**（自建应用）：
   - 可见范围：只加试点名单。
   - 企业可信 IP：填服务器的出口 IP。
   - 接收消息 → 设置 API 接收：URL 填 `https://<机器人域名>/wecom/callback`，Token 和 EncodingAESKey 与 `bot.env` 一致。**点保存时企业微信会立刻请求这个地址验证**，所以必须在机器人启动之后再保存。

5. **启动 Console 并授权管理员**：

   ```bash
   docker compose up -d console
   docker run --rm --network host --env-file /etc/portico/maint.env portico:<版本号> \
     node packages/console/src/cli.ts grant <管理员工号> admin
   docker run --rm --network host --env-file /etc/portico/console.env portico:<版本号> \
     node packages/console/src/cli.ts login-link <管理员工号>
   ```

   打开打印出来的链接（5 分钟内有效、只能用一次），点"登录"。页面顶部应当显示检测到 db 模式的 Runtime 和机器人。

6. **旧系统侧**：把 §4 的 `PORTICO_PUBLIC_KEYS` 那一行配进旧系统的环境变量并重启（见对应模块文档）。

## 9. 上线验收

`pnpm chat` 在生产环境拒绝启动，所以生产环境只能在企业微信里验收。用两个试点账号（一个业务员、一个权限不同的人）各做一遍：

| 操作 | 预期 |
|---|---|
| 问一个本人权限内的问题 | 正常回答；Console 审计页能看到这一条，状态 allow |
| 问别人范围的数据 | 被拒，说明没有权限；审计里是 deny |
| 不在名单里的同事给应用发消息 | 收到"未开通"提示 |
| Console 里停用其中一人，10 秒后他再问 | 被拒 |
| 恢复后再问 | 恢复正常 |
| 停用一个能力，10 秒后问 | 模型说明没有这个能力 |

每一条在审计里都要能用 trace_id 对上；接了旧系统的，再到旧系统日志里按同一个 trace_id 找到对应的一行。

## 10. 日常运维

| 事项 | 怎么做 | 频率 |
|---|---|---|
| 审计清理 | `node packages/store-postgres/src/cli-purge.ts`（用 `maint.env`），按 `PORTICO_AUDIT_RETENTION_DAYS`（默认 180 天） | 每天，cron / systemd timer |
| 结果未知的写操作 | `node packages/store-postgres/src/cli-uncertain.ts check`（用 `maint.env`），有超期记录时退出码 2，接告警 | 每小时 |
| 数据库备份 | `pg_dump -Fc portico`，至少保留 7 天，**定期试一次恢复** | 每天 |
| 存活监控 | 机器人 `/healthz`；Console 页面顶部的心跳提示；容器重启次数 | 持续 |
| 日志 | 容器日志按上面的配置每个服务最多 500 MB；需要长期留存的接入公司日志平台。日志里没有令牌和口令，但有工号 | — |
| 口令与密钥轮换 | 数据库口令：改库里的口令 → 改 env 文件 → 重启对应服务。机器人密钥：先把新公钥加进 `PORTICO_ASSERTION_PUBLIC_KEYS`（两把并存）重启 Runtime，再换机器人私钥。委托密钥：见部署手册 §4.7 | 至少每年；人员变动时立即 |
| 升级 | 构建新镜像 → 用新镜像跑迁移 → `docker compose up -d`（改 `image` 版本号）→ 按 §9 抽查两条 | 按需 |

## 11. 紧急停止与回滚

从轻到重：

1. **停一个人**：Console 员工页停用，或 `cli.ts subject <工号> disable`（用 `console.env`）。10 秒内生效。
2. **停一个能力**：Console 能力页停用，或 `cli.ts capability <能力ID> disable <原因>`。10 秒内生效。
3. **停整个 AI 入口**：`docker compose stop bot`。员工发消息不再有回复；Runtime 和 Console 不受影响，审计还在。
4. **切断旧系统接入**：旧系统删掉 `PORTICO_PUBLIC_KEYS` 并重启，薄接口整体关闭，旧系统原有功能不受影响。
5. **回滚代码**：把 `image` 改回上一个版本号再 `up -d`。**如果这次升级跑过迁移**，旧代码会因为库版本比它新而拒绝启动——这时只能前滚修复，或者人工回退数据库（见部署手册 §4.1）。

## 12. 已知限制

- **只能单实例**：机器人的防重放、消息去重、待确认操作，Console 的草稿和登录限速都在进程内。不要开多个副本。
- **Console 登录**：扫码登录还没做，生产环境只能用服务器上生成的一次性链接，所以 Console 只能放在内网。
- **本文未实测**：首次部署时把每一步的实际输出和偏差记下来，回填到这里。
