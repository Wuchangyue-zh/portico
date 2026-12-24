# Portico 首个真实模块：客服平台管理 API（platform_management_api）

- 状态：设计稿，待确认 §7 的问题后开工
- 日期：2026-12-24
- 作者：Quick
- 依据：V1.2 修订稿（接入路径 A：有源码，加薄身份透传接口）、认证设计、Console 设计

## 1. 系统概况（只读阅读源码得出，未运行）

| 项 | 实际情况 |
|---|---|
| 位置 | 公司内部仓库（不公开），基于 `develop` 分支 |
| 技术栈 | Node.js，CommonJS，Koa 2 + koa-router 7，Mongoose 5（MongoDB），无 TypeScript、无构建 |
| 运行时 | 测试镜像 `node:16.13.0-alpine`，生产镜像 `node:18-alpine` |
| 规模 | 72 个 controller、113 个 model，`router/index.js` 注册 267 个 `/api/...` 路由（另有 `router/<子目录>` 若干） |
| 外部依赖 | MongoDB、RabbitMQ、SAP（soap）、MySQL（`fanketong`）、企业微信通讯录同步 |
| 员工标识 | `User.JobNumber`，10 位工号，左补 0（登录时 `padStart(10,'0')`）；从企业微信通讯录 `gonghao` 同步 |

### 1.1 身份与数据范围

旧系统在一个全局中间件里按当前用户算数据范围：业务员按所属销售组织（区域 → 办事处 → 营销部门 → 分区，取第一个有值的）看负责的医院，客服按省份看，少数管理员角色看全部；部分返回字段按范围打码。只有少数接口使用这个范围。

## 2. 安全评估（细节不在公开仓库记录）

阅读源码时发现旧系统在认证、日志、访问控制和静态文件服务上有若干问题。细节已整理成内部说明转交旧系统负责人，**不写进本公开仓库**；本文用到的地方只写结论。

**对 Portico 的含义**：Portico 不复用旧系统现有的会话机制，也不调用它现有的接口；按路径 A，在旧系统里加一个**独立的、失败即拒绝的**薄接口（§4），只认 Portico 签发的短时委托令牌。

## 3. 第一个能力：`kf.hospital.search`（查医院）

选它的理由：
- 只读；
- 旧系统里**已经有明确的数据范围规则**（业务员看自己负责的医院、客服看本省、管理员看全部），能验证 Portico "数据范围只认旧系统"这条原则；
- 返回的是机构信息，不含个人信息，数据分级可定为 `internal`（可以给模型）；
- 业务员日常最常问（"我负责哪些医院""XX 医院是几级"）。

暂不选：医护人员信息（DNInformation，含手机号，属个人信息，数据分级至少 `confidential`，放第二批）；订单（旧系统的订单接口没有按员工限定范围，需要业务方先定规则）。

### 3.1 契约草案

- 能力 `kf.hospital.search` 1.0.0，只读，`data_classification: internal`。
- 入参：
  - `name`：可选，医院名称包含，1～50 字，**按字面匹配**（转义正则元字符）；
  - `province_name`：可选，精确匹配；
  - `hospital_level`：可选，按开头匹配（“二级”匹配二级甲等、二级乙等；不按包含匹配）；
  - `limit`：1～50，默认 20。**第一版不做翻页**：返回 `total` 和 `truncated`，超过 50 家时让员工缩小条件（见 §8.2）。
- 出参：`rows[]`（`code, name, province_name, city, county, type, hospital_level, sk_level, gk_level, address`）、`total`、`truncated`。
- 排除：名称含"作废"的医院（与旧接口一致）。
- **不返回**：`Telephone`、证书号、积分等字段（第一批先最小化，业务方要再加）。

### 3.2 数据范围：完全由旧系统算

Portico 这一侧只判断"这个员工能不能用 `kf.hospital.search`"（Console 里给组勾能力）；**看哪些医院由旧系统按它自己的规则算**，Portico 不复制一份规则。

旧系统侧沿用它现有的范围规则，但**任何不确定的情况都拒绝或返回空**，结果永远是旧接口结果的子集：

| 用户情况 | 薄接口 |
|---|---|
| 工号不存在 / 账号停用 / 已离职 | 拒绝（`SUBJECT_UNKNOWN` / `SUBJECT_DISABLED`） |
| 业务员，有负责的医院 | 只看负责的医院 |
| 业务员，一家负责医院都没有 | 返回空列表 |
| 客服 | 本省；没有配置省份则拒绝 |
| 管理员角色 | 全部 |
| 既不是业务员也不是客服 | 拒绝（`NO_DATA_SCOPE`） |
| 特定合作方角色 | 只看民营医院（与旧系统一致） |

## 4. 旧系统侧改动（最小侵入）

全部放在新目录 `portico/`，**不改任何现有接口的行为**：

```
platform_management_api/
├── portico/
│   ├── verify.js       验 Portico 的委托令牌（Node 内置 crypto，ES256，不加依赖）
│   ├── scope.js        从旧系统鉴权中间件抽出的"算数据范围"函数（纯函数）
│   ├── hospital.js     kf.hospital.search 的查询（失败即拒绝）
│   └── router.js       POST /portico/v1/kf.hospital.search
└── tests/portico/      上面几个文件的测试
```

- **`app.js` 只改一行**：在旧系统鉴权中间件之前挂 `require('./portico').middleware()`。（挂在旧系统鉴权中间件前面，自己验令牌，不依赖、也不经过旧系统原有的鉴权和请求日志。）
- `scope.js` 是从旧系统鉴权中间件原样抽出的函数。**第一步只给 Portico 用，原中间件不改**；等旧系统负责人同意后，再让原中间件也调它，那时两边才真正"同一个来源"。在那之前，用一个对照测试保证两份逻辑对同样的用户算出同样的范围。
- 不用 `jose`（6.x 只有 ESM，旧系统跑 Node 16）；用 `crypto.verify('sha256', data, {key, dsaEncoding: 'ieee-p1363'}, sig)`，约 60 行。
- 新增配置走**环境变量**，不改旧系统的配置文件：`PORTICO_PUBLIC_KEYS`（Portico 委托令牌公钥，可多把轮换）、`PORTICO_ISSUER`、`PORTICO_AUDIENCE`。管理员角色沿用旧系统中间件里的定义，由守卫测试保证两边一致。

### 4.1 委托令牌（Portico → 旧系统）

Portico 验完员工身份、过完 Console 策略之后，**用自己的私钥**签一个短时令牌发给旧系统（不是转发机器人签的断言）：

| 字段 | 值 |
|---|---|
| 头 | `alg: ES256`，`typ: portico-delegation+jwt`，`kid` |
| `iss` | `portico` |
| `aud` | `platform_management_api`（旧系统只认这个） |
| `sub` | 10 位工号 |
| `cap` | `kf.hospital.search`（令牌只能用于这一个能力） |
| `trc` | Portico 的 trace_id（旧系统写进自己的日志，两边能对上） |
| `iat` / `exp` | 寿命 ≤ 60 秒 |
| `jti` | 随机；旧系统在进程内记 60 秒，防重放 |

旧系统拿 `sub` 去查 `User.JobNumber`，**不认旧系统原有的会话凭据**。

## 5. Portico 侧改动

- 新包 `@portico/adapter-kf`：实现适配器接口，签委托令牌、调薄接口、把旧系统返回映射成契约字段；超时 5 秒；旧系统错误码映射到 Portico 错误码。
- 契约 `contracts/kf.hospital.search.yaml`。
- 新配置：`PORTICO_DELEGATION_SIGNING_KEY`（私钥，`pnpm bot:keygen` 同样的方式生成）、`PORTICO_KF_BASE_URL`。
- Console 策略：给组勾 `kf.hospital.search`；数据范围一栏标"由旧系统决定"。**契约 schema 目前要求能力声明自己的范围维度，是否要加一个"范围由旧系统决定"的声明，动手时按现有 schema 再定**，定了记到这里。

## 6. 测试与验收

1. 旧系统侧单测（`tests/portico/`，用 Node 自带 `node:test`，不加依赖）：令牌验签（过期、错 aud、错 cap、错 kid、重放、`alg: none`）、`scope.js` 七种用户情况、名称转义。
2. **对照测试**：同一批测试用户，薄接口的结果 ⊆ 旧的医院列表接口 的结果；在旧接口本身有范围限制的用户上两者相等。
3. Portico 侧：适配器单测 + 起旧系统做联合测试。
4. 终端对话验收：业务员问"我负责哪些医院"、客服问本省三级医院、无范围的人被拒、停用员工后 10 秒内查不了。

## 7. 开工前需要确认

1. **测试数据**：本机 `localhost:27017` 有没有 MongoDB、`platform_test` 里有没有能用的医院和用户数据？没有的话，能否给一个测试环境的库（只读账号即可）？
2. **能否在旧系统仓库开分支**：建议我在 `feature/portico-adapter` 分支上加 §4 的文件，只提交到本地，不推送；由你或旧系统负责人审过再合并。
3. **测试账号**：业务员、客服、管理员各一个的工号。
4. **§2 的安全问题**转给旧系统负责人处理（内部说明另行提供），和 Portico 接不接无关。

## 8. 实施记录

### 8.1 2026-12-24 开工前检查

- 用户同意在旧系统仓库开 `feature/portico-adapter` 分支（只本地提交，不推送）。
- **本机没有 MongoDB**：27017 无监听，没有 mongod/mongosh/docker；探查脚本连接 `localhost:27017/platform_test` 报 `MongooseServerSelectionError`。本机 Node 为 24.18.0，旧系统依赖的 mongoose 为 5.13.22。
- **旧系统工作区不干净**：`develop` 上有未提交的 `schedule.js`、`schedule/customerContactVisit/dingTalk.js`（用户自己的进行中工作），所以**没有建分支**，没有碰这两个文件。
- 兼容性约束：旧系统测试镜像是 Node 16.13，`node:test` 要 16.17+/18+；新代码本身要能在 Node 16 运行（`crypto.verify` 的 `dsaEncoding: 'ieee-p1363'` 在 Node 16 可用），测试在本机 Node 24 上跑。

### 8.2 2026-12-24 Portico 侧（不需要数据库、不需要旧系统）

新包 `packages/adapter-kf`（`@portico/adapter-kf`）：

| 文件 | 内容 |
|---|---|
| `contracts/kf.hospital.search.json` | 能力契约 1.0.0（draft）。`permission.requires_data_scope=false`、`data_scope.enforced_by=source_system`、`actor_propagation.mode=oauth_delegated`、`data_classification=internal` |
| `src/protocol.ts` | 线上协议常量：`typ=portico-delegation+jwt`、寿命上限 60 秒、路径 `/portico/v1/<能力>`、旧系统错误码 6 个、响应上限 1 MB。**旧系统那份实现必须与它一致** |
| `src/delegation.ts` | `DelegationSigner`：只收带 kid 的 P-256 私钥（旧系统 Node 16 用内置 crypto 验），默认 30 秒，签 iss/aud/sub/cap/trc/iat/exp/jti |
| `src/hospital-search.ts` | `KfHospitalSearchAdapter`（`adapter://kf/portico-v1`） |
| `src/config.ts` | `kfAdapterFromEnv`：`PORTICO_KF_BASE_URL`（空 = 不接）、`PORTICO_DELEGATION_SIGNING_KEY`、`PORTICO_KF_AUDIENCE`（默认 `platform_management_api`）、`PORTICO_KF_ALLOW_INSECURE_URL` |

决定（Quick）：
1. **范围怎么在契约里表达**：现有 schema 已有 `data_scope.enforced_by=source_system`，`dimensions` 至少一项，写 `["hospital"]` 作说明；`requires_data_scope=false`，网关不按它收紧。Console 的 `dimensionsOf` 改为只算 `requires_data_scope=true` 的契约，否则组表单会多出一个"hospital"让管理员以为要在 Portico 配。
2. **第一版不做翻页**：翻页游标要旧系统签名并绑定调用人，第一版先不加复杂度；`limit≤50` + `total` + `truncated`，契约描述里要求模型让员工缩小条件。
3. **旧系统响应按白名单处理**：只取 10 个约定字段（多余的如电话、证书号、`_id` 丢掉）；`code`/`name` 必填；字段必须是 ≤200 字的字符串，空串当 null；行数不得超过请求的 limit；`total` 必须是 ≥ 行数的整数；非 JSON/非 UTF-8/超 1 MB/`ok=true` 但非 200 一律 `UPSTREAM_UNAVAILABLE`，**不把旧系统原文给模型**。
4. **错误映射**：`SUBJECT_UNKNOWN`/`SUBJECT_DISABLED`/`NO_DATA_SCOPE` → `FORBIDDEN`（固定中文文案）；`VALIDATION_ERROR` → `VALIDATION_ERROR`；`TOKEN_INVALID` → `UPSTREAM_UNAVAILABLE`（是 Portico 对接配置问题，不能让模型换参数重试）；其他 → `UPSTREAM_UNAVAILABLE`。
5. 请求：只转发 `name/province_name/hospital_level/limit`，身份只取 `ctx.actor.subjectId`；`redirect: "error"`；中止信号 = 网关的 `ctx.signal` ∪ 适配器自己的 5 秒；非回环地址必须 https。

还没做：接进 `scripts/mcp-server.ts`（等旧系统薄接口能跑再接）；`pnpm bot:keygen` 之类的委托密钥生成命令；`.env.example` 与部署手册。

### 8.3 2026-12-24 旧系统侧（worktree `platform_management_api-portico`，分支 `feature/portico-adapter`）

| 文件 | 内容 |
|---|---|
| `portico/protocol.js` | 与 `packages/adapter-kf/src/protocol.ts` 对应的常量 |
| `portico/verify.js` | `DelegationVerifier`：Node 内置 `crypto.verify`（ieee-p1363），头部只许 alg/typ/kid，规范 base64url，iss/aud/cap/sub/trc/jti/iat/exp 全校验，±5 秒偏差，jti 进程内防重放（签名通过之后才记，缓存上限 1 万、满了拒绝） |
| `portico/scope.js` | `legacyRegion`（旧系统范围规则原样照抄）+ `resolveHospitalScope`（失败即拒绝） |
| `portico/hospital.js` | 参数白名单、查询条件、字段映射（截断到 200 字）、`searchHospitals`（数据访问注入） |
| `portico/router.js` | Koa 中间件，固定错误文案，一请求一行日志（不含令牌、请求体、用户对象） |
| `portico/mongo.js` | 生产数据访问：现有 mongoose 模型，只读，`maxTimeMS` 4 秒，工号取 2 条以发现重复 |
| `portico/index.js` | 读环境变量，`PORTICO_PUBLIC_KEYS` 不设 = 不启用（/portico/ 一律 500），设错 = 起不来 |
| `tests/portico/*.test.js` | `node:test`：验签、范围规则、查询、中间件、**与旧接口的对照**（照抄其过滤逻辑，在内存数据上比：结果是子集，旧接口有限制时相等）、**跨实现**（用 Portico 的 jose 签发方签、这里验） |

与 §3.2 的差异：
- 工号**精确**匹配，不像登录那样补零：Portico 里员工标识必须就是 10 位 `JobNumber`。
- 客服只配了省份编码、没配省份名称时，这里仍按省份编码过滤。
- 管理员角色不要求 `Type`（与旧系统一致）。
- 用户没有角色：这里 `NO_DATA_SCOPE`。

还没做：真实数据上的对照（等测试库）。

### 8.4 2026-12-24 Portico 侧收尾

- **接进 `pnpm mcp:serve`**：`createDemoApp` 新增 `extra`（契约、适配器、MCP 工具绑定、code 模式的额外组），`buildDemoRegistry(extraContracts)`；mock-legacy 仍不依赖 adapter-kf，由 `scripts/mcp-server.ts` 调 `kfExtraFromEnv` 组装后传入。设置了 `PORTICO_KF_BASE_URL` 才接；配置不全退出码 1；启动日志打印接入地址。额外组与示例组重名时启动报错。
- MCP 工具名 `kf_hospital_search`（`KF_TOOLS`）。code 模式示例组 `portico-kf-hospital`：只有 `kf.hospital.read`，不配数据维度。
- **Console** 按同一个 `PORTICO_KF_BASE_URL` 决定能力目录里是否有 `kf.hospital.search`（只要契约，不要私钥）。
- **`pnpm delegation:keygen [kid] [--force]`**：私钥写进 `.env`（不打印），公钥按客服平台要的格式打印一行 `PORTICO_PUBLIC_KEYS=...`；`--show-public` 从已有私钥重新算公钥。轮换顺序写在部署手册 §4.7。
- 镜像：Dockerfile 补 `packages/adapter-kf/package.json`；CI 镜像加载检查加上 adapter-kf（含读契约文件）。
- `.env.example` 第 6 组、部署手册 §4.7。
- 测试：`wiring.test.ts` 经真实 MCP 客户端验证——kf 组看得到工具、销售组看不到；调用到适配器时令牌 sub 是调用人；无权限直接调用 `FORBIDDEN` 且请求不发出；多塞参数 `VALIDATION_ERROR` 且请求不发出；不传 `extra` 时行为不变。密钥生成 3 项。

### 8.5 2026-12-24 等级改为按开头匹配

本机完整链路验收发现：员工问"二级医院"时，模型按"二级"精确查到 0 家，只好再取全部自己筛选，多一次调用。客服平台侧把等级条件改成按开头匹配（转义后加 `^`），不按包含匹配，元字符按字面；契约与工具说明同步写明。等级条件仍叠加在范围条件之后，不能扩大范围（有测试）。
