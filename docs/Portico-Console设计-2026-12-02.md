# Portico Console 设计

- 日期：2026-12-02
- 状态：**C1–C3 已实施**（2026-12-02，见 §13）；C4（企业微信扫码登录）仍为提议
- 关联：[V1.2 规划](Portico-规划修订-V1.2-2026-11-26.md) §3（四层形态中的"控制"层）、§8 M2；[持久化设计](Portico-持久化设计-2026-11-30.md)；[认证设计](Portico-认证设计-2026-12-01.md)

## 1. 为什么现在只写设计，不写代码

现在管理员要做的事都靠手工完成：

| 要做的事 | 现在怎么做 | 问题 |
|---|---|---|
| 谁能用机器人、对应哪个工号 | `.env` 里的 `PORTICO_BOT_DIRECTORY`（一段 JSON） | 改一次要重启；没有改动记录；JSON 写错整个服务起不来 |
| 每个组能用哪些能力、能看哪些数据 | 代码里的 `buildGroupPolicies()` | 改权限要改代码、重新部署 |
| 查审计 | 直接查库，或用 `pnpm db:uncertain` | 只有工程师能查，IT 和业务负责人看不到 |
| 结果不确定的写操作 | 命令行 `db:uncertain list / resolve` | 同上 |
| 临时下线一个能力 | 改契约文件、重新部署 | 出事时太慢 |

试点阶段只有几个人，手工方式还能应付。但 **M1 的验收标准"越权 0 次、能追溯到员工本人"需要拿得出给人看的证据**，M2 的"勾选矩阵 + 审计查看"也写进了里程碑。所以设计先定下来，等真实链路跑通后再按 §11 的顺序实现。

## 2. 范围

**做（MVP）：**
1. 审计查看（只读）
2. 员工与组：取代 `PORTICO_BOT_DIRECTORY`
3. 角色 × 能力勾选矩阵，以及每个组的数据范围：取代 `buildGroupPolicies()`
4. 授权模拟：看某个员工对某个能力"会不会被放行、范围是什么"，**不调用旧系统**
5. 能力紧急停用与恢复
6. 结果不确定的写操作的人工核对，与 CLI 功能相同
7. Console 自身的操作审计

**不做：**
- **不做账号体系、不做 IdP。**登录借用企业微信（§6）。
- **不在界面上编辑契约。**契约是代码的一部分：要有版本、要走代码评审、要跑回归测试。Console 只负责显示契约和控制它是否启用（§5.4）。契约审核页放到 Connect 那一层再做（V1.2 C-02）。
- **不展示旧系统的业务数据。**Console 只展示"谁、什么时候、调了什么、结果如何"，不展示订单内容。否则管理员就能借 Console 看到员工能看的数据，这本身就是一个越权通道。
- 不做多租户运营后台、不做计费。

## 3. 用户与权限

Console 有自己的三种角色，互相分离：

| 角色 | 能做什么 | 不能做什么 |
|---|---|---|
| `auditor` 审计员 | 查看审计、导出、查看 Console 操作记录 | 不能改任何配置 |
| `admin` 管理员 | 管员工、组、权限矩阵；停用/恢复能力；授权模拟 | **不能**删改审计；**不能**给自己授予 Console 角色 |
| `operator` 运维 | 核对结果不确定的写操作 | 不能改权限 |

- Console 角色的授予只走命令行 `pnpm console:grant <工号> <角色>`，要在服务器上执行。这样一个被盗的 admin 会话没法给自己或同伙升级。
- 一个人可以同时拥有多个角色。试点阶段通常就是你自己一个人兼任全部角色。
- 第一个管理员同样用这条命令创建，不需要任何"默认密码"。

## 4. 架构

```text
浏览器 ──HTTPS(反代)──▶ Console 服务（新包 @portico/console，独立端口 8200）
                          │  读写
                          ▼
                     PostgreSQL（portico schema）
                     ▲                    ▲
          读取员工与组 │                    │ 读取组权限、停用名单、能力状态
                     │                    │
                im-bot 服务            Runtime（MCP 服务）
```

**决定与理由：**

1. **独立进程、独立端口，不挂在 MCP 服务上。**MCP 服务是数据通道，要对 AI 客户端开放；Console 是管理通道，只给少数人用。放在同一个监听口上，MCP 那边任何一个解析漏洞都会直接暴露管理接口；分开后，两边可以有不同的网络策略（例如 Console 只允许内网访问）。代码仍在同一个仓库、同一个 monorepo 里。默认只监听 `127.0.0.1`。
2. **服务端直接渲染 HTML，不引入前端框架，也不加构建步骤。**项目的约定是"源码由 Node 直接运行"。上 React 或 Vue 就要引入打包工具，CI、Dockerfile、依赖许可证清单都会跟着变复杂。Console 是表单加表格，服务端渲染够用。少量交互（如勾选矩阵的"未保存"提示）用一个静态 JS 文件实现，不写内联脚本，配合严格的 CSP（§7）。
   - 代价：交互体验比单页应用朴素。等页面多到服务端渲染撑不住时再评估，届时前端单独成包，不影响后端。
3. **数据库是员工、组、权限的唯一来源。**im-bot 和 Runtime 都从库里读，Console 是唯一的写入方，不再有"`.env` 一份、代码一份"的情况。
4. **代码里的策略继续保留，用于测试和演示。**新增 `PORTICO_POLICY_SOURCE=code|db`：默认 `code`（现有 800 多项测试和 `pnpm demo` 不受影响），试点和生产环境用 `db`。

## 5. 数据模型（迁移 0005）

新增的表都在 `portico` schema 下，全部带 `org_id`。**0001 到 0004 不改。**

```sql
-- 员工：平台账号 → 旧系统工号
employees (
  org_id, platform ('wecom'|'dingtalk'), platform_user_id,
  subject_id, display_name, status ('active'|'disabled'),
  created_at, updated_at,
  PRIMARY KEY (org_id, platform, platform_user_id)
)
-- 同一个工号可以在多个平台各有一个账号；停用以工号为单位（见 §5.3）

groups (org_id, group_name, description, created_at,  PRIMARY KEY (org_id, group_name))
group_members (org_id, group_name, subject_id,           PRIMARY KEY (org_id, group_name, subject_id))
group_permissions (org_id, group_name, permission,       PRIMARY KEY (org_id, group_name, permission))
group_scopes (org_id, group_name, dimension, values text[] NOT NULL,
              PRIMARY KEY (org_id, group_name, dimension))   -- values 里允许 '*'

-- 能力的运行状态：只能把契约文件里已是 published 的能力停用或恢复
capability_overrides (org_id, capability_id, version, state ('disabled'), reason, updated_by, updated_at)

-- 策略版本号：每次改动加 1；Runtime 和 im-bot 据此判断缓存是否过期
policy_revisions (org_id PRIMARY KEY, revision bigint NOT NULL, updated_at)

-- 每次保存的完整快照，用于对比差异和回滚
policy_snapshots (org_id, revision, snapshot jsonb, created_by, created_at, PRIMARY KEY (org_id, revision))

-- Console 角色
console_roles (org_id, subject_id, role ('admin'|'auditor'|'operator'), granted_at, PRIMARY KEY (org_id, subject_id, role))

-- Console 的会话（服务端存储，cookie 里只放随机 ID 的哈希对应值）
console_sessions (session_hash PRIMARY KEY, org_id, subject_id, csrf_token_hash, created_at, last_seen_at, expires_at)

-- Console 自身的操作审计：只能追加，沿用 audit_events 的防改写触发器
admin_events (event_id, occurred_at, org_id, admin_subject_id, action, target, before jsonb, after jsonb, trace_id)
```

### 5.1 为什么 Console 操作审计不复用 `audit_events`

`audit_events` 记录的是"员工调用能力"，`capability_id` 是必填字段，`decision/result_status` 的取值也都是为能力调用设计的。管理操作要的是改动前后的值（before/after），硬塞进去只会把两类查询都弄脏。所以单独建一张表，防改写的规则保持一致：触发器禁止 UPDATE，删除只能由清理函数按保留期执行，默认保留 **3 年**（权限变更记录比调用记录更需要长期保存）。

### 5.2 改动怎么生效

- 每次保存都在**同一个事务**里完成三件事：改表、`policy_revisions.revision + 1`、写快照和 `admin_events`。
- Runtime 和 im-bot 每 **10 秒**轮询一次版本号（只查一行），版本变了才重新加载整份策略。另外用 `LISTEN/NOTIFY` 做即时通知。不只依赖 NOTIFY，是因为连接一断通知就会丢，必须有轮询兜底。
- 加载失败（例如库暂时连不上）时**沿用上一份已加载的策略，并打告警**。**冷启动时如果一份策略都没加载到，就拒绝所有调用（fail-closed）**，不会退回到"全放行"。

### 5.3 撤销权限要多久才生效（最需要算清楚的一点）

现在的链路里，员工所属的组是**写在机器人签发的断言里**的。所以把一个人移出某个组，要等两层都过期才会生效：

```
im-bot 的身份目录缓存（现在是 10 分钟） + 断言有效期（现在最长 300 秒） ≈ 15 分钟
```

对"员工离职、权限马上收回"的场景，这太慢了。设计如下：

1. **Runtime 自己检查停用名单**：每次调用都核对 `subjects.status`（实现时表名定为 `subjects`），按工号查，结果随 10 秒轮询的策略一起缓存。被停用的员工即使手里有未过期的断言，最多 10 秒后也会被拒绝，拒绝原因记为 `SUBJECT_DISABLED`。
2. **im-bot 改用数据库目录后，缓存时间从 10 分钟降到 60 秒**（静态表时代缓存 10 分钟是为了少读文件，换成读库后没有这个必要）。
3. **组权限本身（组能做什么）由 Runtime 从库里读**，不受断言影响，10 秒内生效。只有"某人属于哪些组"还写在断言里，会有最长 300 秒的延迟。界面上要把这个延迟写清楚，不能让管理员以为点了保存就立刻生效。
4. 后续可以再进一步：断言里不再带组，由 Runtime 按工号自己从库里查。这样延迟统一成 10 秒，代价是 Runtime 和 im-bot 必须用同一个库。**放到 C2 再定。**

### 5.4 契约文件状态与 Console 停用开关的关系

能力最终能不能用，取两者中更严格的那个：

| 契约文件 `status` | Console 开关 | 结果 |
|---|---|---|
| `draft` / `validating` / `deprecated` / `disabled` | 任意 | 不可用（Console 改不了） |
| `published` | 未停用 | 可用 |
| `published` | 已停用 | 不可用，拒绝原因 `CAPABILITY_DISABLED` |

也就是说，**Console 只能让能力"更少"，不能让它"更多"。**上线新能力仍然要走"改契约 → 代码评审 → 回归测试 → 部署"。这是故意的：上线是工程行为，紧急停用是运维行为，后者要快，前者要稳。

## 6. 登录

**正式方式：企业微信扫码登录**（企业微信的网页登录 / OAuth2）。

1. 浏览器跳转到企业微信的登录页，带上 `state`（随机值，同时存进一个短期 cookie，防 CSRF）。
2. 员工扫码后，企业微信带着 `code` 回调到 Console。
3. Console 用 `code` 向企业微信换取 userid，查 `employees` 表得到工号，再查 `console_roles` 得到角色。**没有角色的人看到"无权限"，不会自动创建任何账号。**
4. 创建服务端会话。

**前提条件（需要你在企业微信后台配置，`[未验证]`）：**
- 自建应用要设置"网页授权及 JS-SDK"的**可信域名**，并且该域名要能通过 HTTPS 访问。这和机器人回调一样，需要对外域名。
- 具体接口地址和参数以企业微信官方文档为准，写代码前要先核对一遍。现在写出来的只是流程。

**过渡方式：一次性登录链接**（在没有可信域名的阶段使用，例如本机联调）。

- 在服务器上执行 `pnpm console:login-link <工号>`，打印一个 **5 分钟内有效、只能用一次**的链接。链接里是 256 位随机数，库里只存它的哈希值。
- 能在服务器上执行命令的人本来就拥有全部权限，所以这个方式没有引入新的权限。
- 设置 `PORTICO_ENV=production` 时默认关闭，需要显式开启。

不做用户名加密码登录：做了就要管密码存储、重置、暴力破解防护，等于又造一套账号体系，而企业微信已经把这些问题解决了。

## 7. 安全要求（写代码时逐条对照）

| 风险 | 措施 |
|---|---|
| 会话被盗 | cookie 设置 `HttpOnly`、`Secure`、`SameSite=Strict`、`__Host-` 前缀；cookie 里只放随机 ID，库里存它的哈希；空闲 30 分钟或总时长 8 小时后失效；登出时删除服务端记录 |
| CSRF | 除了 SameSite，所有改动请求还要带会话绑定的 CSRF 令牌；改动只接受 POST |
| XSS | 所有输出统一用自动转义的模板函数生成，禁止手工拼接 HTML；CSP 设为 `default-src 'self'; script-src 'self'; object-src 'none'; frame-ancestors 'none'`，不允许内联脚本 |
| 导出 CSV 时的公式注入 | 以 `= + - @ \t \r` 开头的单元格前面加 `'`；按 RFC 4180 转义 |
| 越权查看 | 每个请求都在服务端检查角色，不靠"界面上没有这个按钮"；审计员导出审计这个动作本身也写进 `admin_events` |
| 管理员给自己提权 | Console 角色只能在服务器上用命令行授予（§3） |
| 改错权限导致大面积越权或停摆 | 保存前显示差异预览和**受影响的员工人数**；可以一键回滚到任意快照（回滚本身算一次新的改动，版本号继续加 1） |
| 授权模拟变成查数据的后门 | 模拟只运行策略判断（权限加数据范围计算），**不调用适配器、不访问旧系统**；结果只显示放行或拒绝、原因、生效的范围 |
| 暴露到公网 | 默认只监听 `127.0.0.1`；部署手册要求 Console 只通过内网反向代理访问，不和机器人回调共用公网入口 |
| 登录接口被刷 | 按 IP 限速；登录回调里的 `state` 必须匹配且只能用一次 |

## 8. 页面

| 页面 | 角色 | 内容 |
|---|---|---|
| 审计 | auditor | 筛选条件：时间范围、工号、能力、放行/拒绝、结果、`reason_code`、trace_id；同一个 trace 的 attempt 和 outcome 合并成一行；用游标翻页，不用 offset；导出 CSV（单次最多 1 万行）；页面上标出这批记录的保留期限 |
| 员工 | admin | 列表和搜索；新增、停用、恢复；批量导入（CSV，先预览再确认）；每个员工显示所在的组和生效权限 |
| 组与权限矩阵 | admin | 行是组，列是能力的 `permission`，单元格是勾选框；每个组单独一个数据范围编辑区（维度和值，从各能力契约声明的 `data_scope.dimensions` 里选，不能自由填写）；保存前显示差异 |
| 授权模拟 | admin | 选员工和能力，可以填入参，显示放行或拒绝以及原因；也可以选一个能力，列出"哪些员工能用、范围分别是什么" |
| 能力 | admin（停用/恢复），auditor（只读） | 列出已注册的契约：ID、版本、风险等级、`side_effect`、数据密级、负责人、文件中的状态、Console 开关；停用时必须填写原因 |
| 待核对 | operator | 列出结果不确定的写操作，按 CLI `resolve` 的两种结论处理；必须填写依据（例如"已在 ERP 中查到单号 ×××"） |
| 操作记录 | auditor | `admin_events`，能看到每次改动的前后差异 |
| 版本与回滚 | admin | 策略快照列表、任意两版之间的差异、回滚 |

**勾选矩阵上的一条硬规则**：契约要求数据范围的能力（`requires_data_scope: true`），如果某个组有权限、但没配齐它要求的维度，矩阵里要标红，并说明"这个组的员工看不到这个能力"。这对应 runtime 现在的 fail-closed 行为（`portico-readonly` 那条注释说的就是这个坑）。界面上必须让管理员看得见这一点，否则会被当成 bug 报上来。

## 9. 从现有配置迁移过来

1. 执行 `pnpm db:migrate`，迁移到 0005。
2. 执行 `pnpm console:import`，从 `PORTICO_BOT_DIRECTORY` 和 `buildGroupPolicies()`（或者一个 JSON 文件）导入员工、组、权限和数据范围，生成版本 1 的快照。**先打印将要导入的内容，确认后才写库**；库里已有数据时拒绝导入。
3. Runtime 和 im-bot 都设置 `PORTICO_POLICY_SOURCE=db`，然后重启。
4. 执行 `pnpm console:grant <你的工号> admin`，再分别授予 `auditor` 和 `operator`。
5. 确认无误后，把 `.env` 里的 `PORTICO_BOT_DIRECTORY` 删掉。`db` 模式下如果仍然配置了它，启动时直接报错，免得出现两份数据、不知道以哪份为准。

## 10. 测试要求

- **策略来源等价**：同一份策略，从代码加载和从库加载，对 P01/P04/P06 的全部用例给出相同的结论。
- **生效时间**：停用员工后，在注入的时钟下第 10 秒必须被拒绝；改组权限同样第 10 秒生效。另加反向探针：没到时间就不能已经生效。
- **fail-closed**：冷启动加载不到策略时拒绝所有调用；运行中加载失败时沿用旧策略，不会退回到"全放行"。
- **Console 只能收紧**：契约文件是 draft 的能力，无论 Console 怎么设置都不可用。
- **安全**：没有 CSRF 令牌的 POST 返回 403；跨站 cookie 不会被带上；所有用户可控的字段都用 `<script>` 和 `"><img onerror>` 试一遍，确认被转义；CSV 公式注入；只有 auditor 角色的人调用 admin 接口返回 403；登录链接用第二次失效。
- **审计完整**：每一个会产生改动的接口都必须有对应的 `admin_events`。沿用 `audit-throws` 的做法，写一条守卫测试，扫描路由表来保证这一点。
- **授权模拟不访问旧系统**：在适配器上打桩，断言模拟过程中调用次数为 0。

## 11. 实施顺序

| 阶段 | 内容 | 前提 | 大致工作量 |
|---|---|---|---|
| C1 | 审计查看页加一次性登录链接（只读，不引入新表以外的写入） | 无 | 2–3 天 |
| C2 | 迁移 0005；`PORTICO_POLICY_SOURCE=db`；im-bot 和 Runtime 从库读取；停用名单；`console:import` / `console:grant` | C1 | 3–4 天 |
| C3 | 员工页、权限矩阵、版本与回滚、授权模拟、能力停用 | C2 | 4–5 天 |
| C4 | 企业微信扫码登录 | 有对外域名，后台配置了可信域名 | 1–2 天 |
| 之后 | 契约审核页（跟 Connect 一起做） | Connect 出了草案格式 | 另行设计 |

建议在 **M1 真实链路跑通之后**开始做 C1。C1 是只读的，如果试点汇报需要审计证据，可以提前做。

## 12. 待定事项

1. **断言里还带不带组**（§5.3 第 4 点）：倾向于去掉，由 Runtime 自己查，C2 时再定。
2. **钉钉登录**：现在只设计了企业微信，钉钉接入时再加。数据模型已经预留了 `platform` 字段。
3. **多人审批**（例如改权限需要第二个人批准）：试点阶段只有一个管理员，不做；表结构不会妨碍以后加。
4. **审计查询性能**：现有索引可以支撑按组织加时间、按员工加时间、按 trace 查询。按能力筛选是否需要新索引，等有真实数据量再评估。
5. **Console 页面的语言**：只做中文，不做国际化。开源对外时再考虑。

## 13. 实施记录

### C1（2026-12-02）
- **迁移 0005**（`packages/store-postgres/migrations/0005_console.sql`）：新增 `console_roles`、`console_login_tokens`、`console_sessions`、`admin_events` 四张表，没有改动已有的表。`admin_events` 上的触发器同时禁止 UPDATE 和 **DELETE**：C1 还没有做它的保留期清理，等清理函数做好后再放开 DELETE。生产环境的 `portico_console` 角色如果已经存在，迁移会自动给它授权。
- **新包 `@portico/console`**：
  - `pnpm console:serve`：默认监听 127.0.0.1:8200。启动前做和 Runtime 一样的 `preflight`（迁移是否最新、生产环境是否误用超级用户）。
  - 命令行：`console:grant` / `console:revoke` / `console:roles` / `console:login-link`。撤销角色时，该员工的所有会话会被一起删除。
  - 页面：审计列表（8 个筛选条件，游标翻页，每页 50 条），trace 详情，CSV 导出（最多 10000 行，导出操作本身也记入 `admin_events`）。
- **安全措施（§7 中已经落实的部分）**：
  - **登录链接只在 GET 时显示"确认登录"按钮，点了按钮（POST）才兑换令牌。**原因是 IM 的链接预览、公司网关的 URL 扫描都会先发一次 GET，如果 GET 就兑换，一次性令牌会在员工点开之前就被用掉。这一条设计里没写，是实现时补上的。
  - 兑换令牌用一条带条件的 UPDATE 完成，多个请求同时兑换时只有一个能成功。
  - 每个请求都重新从库里读角色，撤销立即生效。
  - 会话 ID 和 CSRF 令牌在库里只存 sha256；用两个 `__Host-` cookie，都设了 HttpOnly、Secure、SameSite=Strict。CSRF 令牌的原文放在第二个 cookie 里，页面由服务端渲染时读出来填进表单，提交时比对哈希。
  - 校验 Host（防 DNS 重绑定，不通过返回 421）；POST 请求还要校验 Origin。
  - 登录按 IP 限速，每分钟 10 次。
  - CSP 设为 `default-src 'self'`，不写内联脚本和内联样式；所有插值都经过转义模板。
  - CSV 防公式注入，带 BOM。
- **与设计不一致的地方**：
  1. 审计列表里，"尝试"和"结果"**没有合并成一行**，仍然是两行，点 trace 链接才能一起看。合并成一行需要按 trace 分组，翻页游标会复杂很多，等 C3 再做。
  2. ~~`roles.sql` 还没有加 `portico_console` 角色~~ 已在第 10 轮复核修复（R10-04）：roles.sql 新增 `portico_console`，并补齐四个角色对 0005/0006 各表的授权。
  3. 时间一律按北京时间显示和筛选（固定 +08:00），还不支持选择时区。
- **测试**：Console 共 39 项，其中单元测试 16 项，连真实 Postgres 的端到端测试 23 项（每次在临时 schema 里跑）。端到端测试覆盖：令牌只能用一次 / 过期失效 / 并发兑换只有一个成功、GET 不消耗令牌、空闲超时、撤销角色后立即失效、缺少 auditor 角色返回 403、退出时没有 CSRF 令牌返回 403、跨站 Origin 返回 403、错误的 Host 返回 421、登录限速、不能看到其他组织的数据、107 条记录翻页不漏不重、XSS 转义、CSV 公式注入、导出操作写入审计、日志里没有令牌。全量测试 843 项：831 项通过，12 项是只在 CI 跑的角色测试。
- **升级顺序**：先运行 `pnpm db:migrate` 把库升到 5，再升级代码。注意：库升到 5 以后，**旧版本的 Runtime 和 im-bot 重启时会因为库版本比代码新而拒绝启动**（这是持久化设计 §14 的规定），正在运行的进程不受影响。所以迁移和升级代码要放在同一个维护窗口里做。

### C2（2026-12-02）
- **迁移 0006**（`0006_policy.sql`）：新增 `subjects`、`subject_accounts`、`policy_groups`、`group_members`、`group_permissions`、`group_scopes`、`capability_overrides`、`policy_revisions`、`policy_snapshots` 九张表。
  - 员工（工号）和平台账号分成两张表：同一个工号可以同时有企业微信和钉钉账号，停用以工号为单位。
  - 这些策略表的任何一行有增、删、改，都由**触发器**把 `policy_revisions.revision` 加 1。不依赖应用"记得加 1"，所以手工改库也不会漏掉。
  - 快照只能追加，UPDATE 和 DELETE 都会被拒绝。
  - 生产环境的角色如果已经存在，迁移时自动授权：Runtime 和 im-bot（`portico_app`）只读，`portico_console` 可读写。
- **策略来源**由环境变量 `PORTICO_POLICY_SOURCE` 选择，取值 `code` 或 `db`，默认 `code`，现有测试和演示的行为不变。
  - runtime 新增 `policy-source.ts`：`PolicySet`、`RefreshingPolicySource`（每 10 秒查一次版本号，变了才重新加载；冷启动加载失败就抛错，让进程不启动；运行中刷新失败则沿用当前策略，只记录错误类别）、`PolicyGuard`（停用名单检查）。
  - store-postgres 新增 `PostgresPolicyLoader`：在一个**可重复读的只读事务**里读全部策略表，保证读到的是同一时刻的一致快照。
  - `IdentityBridge.fromSource()`：每次解析身份都读当前策略。
- **§5.3 第 4 点已定：db 模式下，组成员关系只认数据库，断言和 IdP 头里带的组一律忽略。**因此员工停用、移出组、能力停用，最多一个刷新周期（10 秒）就生效，不用等断言过期。断言只负责证明"是谁"，和 identity.ts 开头写的原则一致："令牌里只放'你是谁'"。
- **网关**：在 policy 判断之前先查停用名单，新增出口 `EXIT:26`。被拒的调用写入审计，`reason_code` 为新增的 `SUBJECT_DISABLED` 或 `CAPABILITY_DISABLED`，原因码清单从 12 个增加到 14 个。被停用的员工或能力在 `discover` 里也看不到。Console 只能把能力收紧，不能让契约里不可用的能力变得可用。
- **im-bot**：
  - db 模式改用 `PolicyDirectory`，直接读取共享的策略来源，不再另加缓存，生效时间与 Runtime 一样是 10 秒。
  - db 模式下如果同时配置了 `PORTICO_BOT_DIRECTORY`，启动报错，避免出现两份数据不知道以哪份为准。
  - 启动时做 preflight 检查。
- **命令行**：
  - `console:import <文件> [--apply]`：只用于首次导入，不加 `--apply` 只预览；库里已有数据时拒绝。
  - `console:export`：导出当前策略。
  - `console:subject <工号> disable|enable`：停用或恢复员工。
  - `console:capability <ID> disable <原因>|enable`：停用或恢复能力。
  - 所有改动都在同一个事务里完成三件事：加 advisory lock 串行化、写快照、写 `admin_events`。
  - 示例策略文件：`examples/mock-legacy/policy.demo.json`，内容与 `buildGroupPolicies()` 一致。
- **与设计不一致的地方**：
  1. 没有做 `LISTEN/NOTIFY`，只靠轮询。10 秒轮询已经满足生效时间要求；通知在连接断开时会丢，无论如何都得有轮询兜底。
  2. 能力停用按能力 ID 停用所有版本，不区分版本号（设计里的表结构带了 version 列，这里去掉了）。
  3. `console:import` 只能做首次导入。之后的增删组、改权限由 C3 的页面负责，C2 只提供员工停用和能力停用两个最常用的操作。
- **测试**：新增 runtime 17 项、Console 端到端 10 项、im-bot 4 项。覆盖内容：
  - 导入后读出的结果与 `buildGroupPolicies()` 等价；同一组调用在 code 和 db 两种模式下结论一致。
  - db 模式会忽略调用方自己报的组；库里没有的员工一律拒绝。
  - 停用员工、移出组、停用能力都要刷新后才生效（反向探针：刷新前不生效），恢复后重新放行。
  - 用假时钟验证"第 10 秒生效、第 9 秒还没生效"。
  - 触发器：每张表的改动都会让版本号变化，其他组织的改动不影响本组织的版本号。
  - 导入只能做一次；快照不能改、不能删；导出与导入的内容一致；库里没有任何策略时拒绝所有调用。
  - 全量测试 875 项，其中 863 项通过，12 项是只在 CI 跑的角色测试。
- **切换到 db 模式的步骤**：
  1. `pnpm db:migrate`，把库升到版本 6。
  2. `pnpm console:import <文件>`，看一遍预览，确认后加上 `--apply` 再执行。
  3. Runtime 和 im-bot 都设置 `PORTICO_POLICY_SOURCE=db`。im-bot 需要 `PORTICO_DATABASE_URL`，并且要删掉 `PORTICO_BOT_DIRECTORY`。
  4. 重启两个服务。

### C3（2026-12-02）
- **页面**（导航按角色显示；每个请求在服务端单独校验角色）：
  - `/employees`：员工列表与搜索；每个员工显示**实际生效**的权限与数据范围（用与网关同一套 `IdentityBridge` 算出）。
  - `/employees/new`、`/employees/<工号>`：新增或编辑员工的姓名、状态、企业微信 / 钉钉账号、所属组。员工不能删除，只能停用。
  - `/groups`：权限矩阵，行是组，列是契约声明的权限点。库里已有、但契约里没有的权限点也会列出来，不会在页面上悄悄消失。
  - `/groups/new`、`/groups/<组名>`：组的说明和数据范围，维度从契约里选；可以删除组，页面会提示会影响多少成员。
  - `/capabilities`：能力目录（风险、副作用、数据密级、权限点、维度、负责人、契约状态）。管理员可以停用（必须写原因）或恢复，审计员只读。
  - `/simulate`：授权模拟，按网关的顺序依次判断：可见 → 停用名单 → 权限与范围 → 入参。可以查单个员工，也可以列出全部在职员工。
  - `/history`：快照列表与回滚。
  - `/admin-events`：Console 操作记录，可按操作类型筛选，最多显示 200 条。
- **所有写操作都要先预览**：
  - 提交表单后生成一份草稿，列出差异和受影响的员工数（`diffPolicy`），确认后才调用 `replacePolicy` 写库。
  - 草稿只存在内存里，绑定会话的哈希，有效期 10 分钟，用过一次就作废。
  - **在两处都检查版本号**：生成草稿时比对表单里带的版本号，确认时再比对一次。期间有人改过就返回 409，不会覆盖别人的改动。
- **`replacePolicy`**：只改有差异的行。目标里没有的员工改成停用，并清空组和平台账号；先删后插，所以同一次保存里把一个平台账号从 A 挪给 B 也不会撞主键。删除组时，成员关系随外键级联删除。快照和 `admin_events` 在同一个事务里写入，事件里记下变更摘要（最多 50 条）。
- **矩阵标黄**（§8 的硬规则）：组有某个能力的权限，但缺少契约要求的数据维度时，单元格标黄并说明"只靠这个组，组员看不到或调用会被拒绝"。
- **授权模拟不调用适配器**（§7）。测试里同时跑模拟和真实调用，覆盖 8 种情况：放行、越权、入参错误、能力不可见、员工停用、未登记、能力停用、写操作放行。断言两者的**结论和原因码**都一致；另有一条测试确认模拟之后 CRM 的版本号没有变。
- **能力目录**：runtime 的 `CapabilityRegistry` 新增 `all()`；mock-legacy 导出 `buildDemoRegistry()`，Console 与 Runtime 共用同一份契约。真实部署时，把它换成加载自己契约目录的函数即可。
- **实现中发现并修复的问题**：保存策略用的 advisory lock 是整个数据库共享的，原来的锁键只包含组织 ID。同一个库里的多个 schema（并行跑的测试，或多套部署）会因此互相等锁，测试里出现过死锁。现在锁键加上了 `current_schema()`。
- **与设计不一致的地方**：
  1. "待核对"页面没做，继续用 `pnpm db:uncertain`。
  2. 没有单独做"任意两版对比"页面。回滚的预览就是当前版本与目标版本的完整差异，已经能覆盖"回滚前看清楚"的需求。
  3. 操作记录只显示最近 200 条，不支持翻页。
  4. 管理表单的大小上限从 4KB 提到 64KB，因为矩阵里的勾选框比较多。
- **测试**：Console 新增纯逻辑测试 16 项、端到端测试 16 项（真实 Postgres + HTTP），覆盖角色、CSRF、草稿绑定会话、两处版本冲突、XSS 转义、不合规的工号退回表单、矩阵取消勾选、标黄、删除组、能力停用与恢复、模拟、回滚、操作记录。全量 908 项：896 项通过，另有 12 项是只在 CI 跑的角色测试。
- **怎么用**：先按 §4.4 切到 db 模式并完成导入，然后 `pnpm console:grant <工号> admin`（需要看审计的话再加 `auditor`），再 `pnpm console:serve`，用登录链接登录。

### 第 10 轮复核修复（2026-12-02）
- **R10-03**：MCP 的 `list_capabilities` 原来直接问注册中心，不经过停用名单，所以"被停用的员工或能力在发现列表里也看不到"在 MCP 这条路径上不成立。现在 `PorticoMcpApp.listCapabilities` 改走 `gateway.discover`，与网关的过滤一致。新增经真实 MCP 客户端调用 `list_capabilities` 的测试（`examples/mock-legacy/test/mcp_policy.test.ts`）。
- **R10-04**：生产角色补齐，见上面 C1 第 2 条与部署手册 §4.1；属主检查改为覆盖本 schema 下所有函数（以前只查 `purge_expired` 与 `audit_events_immutable`，漏了 `bump_policy_revision` 等）。CI 的角色测试新增 4 项。
- **建议项（同日）**：
  - R10-07：组名禁用 `__proto__` / `constructor` / `prototype`，导出改用 null 原型对象。
  - R10-08：已有员工的平台账号不能在页面上修改。服务端在生成草稿时会再检查一次，除回滚外的任何页面操作只要改了已有员工的账号就拒绝。改账号只能用 `pnpm console:account`。
  - R10-09：迁移 0007 新增 `policy_consumers`。db 模式的 Runtime 和 im-bot 每个刷新周期写一次心跳，Console 管理页顶部显示使用方状态，没有 Runtime 或有落后的进程时显示警告。
  - R10-13：登录后进入 `/`，再按角色分流。
  - 测试：原来"模拟不调用适配器"那项是空转测试，改成静态检查 `policy-model.ts` 不引用任何执行路径。新增机器人与 Runtime 共用 db 策略的联合测试（`im-bot/test/joint-db.test.ts`）。
