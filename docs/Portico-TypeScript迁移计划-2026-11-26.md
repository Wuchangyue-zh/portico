# Portico TypeScript 迁移计划

> 日期：2026-11-26 · 状态：**✅ 已完成（2026-11-30）**：第 0–6 步全部完成，97/97 一一对应，`poc/` 已删除，Python 参考实现保留在 tag `poc-python-final`；GitHub Actions 全绿。后续工作是持久化，见 [持久化设计](Portico-持久化设计-2026-11-30.md)；进度见 §11
> 决策：Portico 自身改用 TypeScript（Node.js），许可证为 Apache-2.0（见 [规划修订 V1.2](Portico-规划修订-V1.2-2026-11-26.md) §13）
> 范围：把 `poc/`（Python）**等价移植**到 TypeScript。迁移期间**不加新功能**。
> 工期均为估算。

---

## 1. 为什么现在迁

- **团队对 Node.js 最熟。** 开源项目早期主要靠一个人维护，主力语言的熟练度直接决定质量和速度。
- **一种语言覆盖全栈。** Console 的网页本来就要写 TS，Runtime 和 Connect 用同一种语言，贡献者的门槛更低。
- **现在迁移成本最低。** PoC 只有约十几个源文件和 97 项测试；等 Runtime 继续长大，迁移代价会成倍增加。
- **`specs/` 不受影响。** 能力契约是 JSON Schema，与语言无关，两个实现读的是同一份文件。

## 2. 迁移纪律

1. **先移植测试，再移植实现。** 测试名与 Python 版逐一对应，作为行为规格。
2. **只做等价移植。** OIDC 直连、身份透传接口、Connect、Console 都放到迁移完成之后。
3. **Python 版冻结。** 迁移期间只作为参考实现，不再改动。如果发现它有 bug，记入 §6 的偏差清单，由 TS 版修正，并补一条测试。
4. **有意为之的行为差异必须登记。** 写进 §6，并配专门的测试。不允许出现"顺手改了"的情况。

## 3. 目标结构

```text
specs/                    契约 Schema 与示例（不动，两个实现共用）
packages/
  contract/               @portico/contract：加载与校验契约、类型定义
  runtime/                @portico/runtime：身份、策略、注册中心、网关、审计、MCP 服务
examples/
  mock-legacy/            mock ERP / CRM 适配器（迁移后演进为"示例旧系统"）
scripts/                  demo、smoke（由 demo.py、smoke_mcp.py 移植）
poc/                      Python 参考实现（迁移完成后删除）
```

`connect/` 和 `console/` 两个包等迁移完成后再建。

## 4. 技术选型（版本在动工时确认）

| 用途 | 选型 | 说明 |
|---|---|---|
| 语言 | TypeScript，`strict` 模式 | Runtime 是安全关键代码，不用纯 JS |
| 运行时 | Node.js：开发推荐 26.13.1（Active LTS），最低支持 24.18 | 源码通过 Node 原生类型擦除直接运行（见 §11） |
| 包管理 | pnpm workspaces | 多包仓库 |
| 测试 | Vitest | — |
| 测试构建工具 | vite | Vitest 的 peer |
| JSON Schema | Ajv（2020-12 方言） | Python 版用 jsonschema Draft 2020-12，两边方言一致 |
| MCP | 官方 TypeScript SDK `@modelcontextprotocol/sdk` | 对应 Python 版的 FastMCP；传输方式同为 streamable HTTP |
| 模式校验 | zod 4 | `@modelcontextprotocol/sdk` 1.x 的必需 peer；迁移期锁定 SDK 1.x（v2 已改用 Standard Schema） |
| 加密 | `node:crypto`（HMAC-SHA256、`timingSafeEqual`） | 不引入第三方加密库 |

## 5. 模块对应关系

| Python（`poc/src/portico_poc/`） | TypeScript | 移植要点 |
|---|---|---|
| `errors.py` | `contract/src/errors.ts`（runtime 只重新导出，不重新定义；见 §11） | 错误码与 `http_status` 保持一致；`to_dict` 改为 **`toDict`**（不用 `toJSON`：`JSON.stringify` 会自动调用 `toJSON` 并传入键名，导致 trace_id 被悄悄写错） |
| `contract.py` | `contract/src/` | 冻结的 dataclass 改为 `readonly` 类型加 `Object.freeze`；`with_status` 返回副本 |
| `identity.py` | `runtime/src/identity.ts` | HMAC 令牌：签名比对用 `timingSafeEqual`，**比对前先确认长度一致**，否则会抛异常 |
| `policy.py` | `runtime/src/policy.ts` | 默认拒绝、fail-closed、越权时显式报错而不是静默缩减范围，逐条对齐 |
| `registry.py` | `runtime/src/registry.ts` | 发现即鉴权；同一 id+version 禁止覆盖 |
| `gateway.py` | `runtime/src/gateway.ts` | 线程池超时改为 Promise 加 `AbortController`（见 §6 D-02） |
| `adapters/base.py` | `runtime/src/adapter.ts` | `ExecutionContext` 增加 `signal: AbortSignal` |
| `adapters/mock_erp.py` | `examples/mock-legacy/erp.ts` | 翻页游标：规范化 JSON 和 base64url 必须与 Python 语义一致（见下文）。因第 2 批测试依赖，**第 3 步就完整移植**；翻页的 12 项测试仍在第 4 步移植 |
| `adapters/mock_crm.py` | `examples/mock-legacy/crm.ts` | 幂等与乐观锁 |
| `mcp_adapter/attribution.py` | `runtime/src/integrations/obot.ts` | Obot 归属头：保留，标为**可选集成** |
| `mcp_adapter/server.py` | `runtime/src/mcp/server.ts` | 环境变量缺失时抛出错误，由 `main` 捕获后以退出码 1 结束（对应 Python 的 `SystemExit`） |
| `demo.py`、`smoke_mcp.py` | `scripts/` | — |

**容易出错的细节**

- **规范化 JSON。** Python 用的是 `json.dumps(sort_keys=True, separators=(",", ":"), ensure_ascii=False)`，而 JS 的 `JSON.stringify` 不会对键排序。必须写一个**递归排序键**的序列化函数，否则游标绑定的摘要会不稳定。
- **日期。** 不用 `new Date(string)` 解析，它在不同时区和格式下行为不一致。对 `YYYY-MM-DD` 先做正则校验，比较时直接比字符串。跨度天数用 UTC 计算。
- **请求头大小写。** Node 收到的请求头一律是小写，这与 Python 版大小写不敏感的读取方式等价。测试里构造请求头时统一用小写。
- **base64url。** 使用 `Buffer.toString("base64url")`，它本身不带填充，与 Python 版去掉 `=` 后的结果一致。

## 6. 行为偏差清单（有意为之）

| ID | 偏差 | 理由 | 对应测试 |
|---|---|---|---|
| D-01 | `format: date` 是否校验：Python jsonschema 默认**不校验** format，只把它当注释 | 迁移阶段与 Python 一致，**不校验**；格式由适配器做业务校验。是否启用 ajv-formats 另行决定 | 新增一条用例，断言当前行为 |
| D-02 | 超时取消：Python 线程无法真正终止（已知局限） | TS 版超时后通过 `AbortSignal` 通知适配器停止 | 新增：超时后适配器收到中止信号 |
| D-03 | 两个 MCP 层测试依赖 FastMCP 的内部结构（`_tool_manager`） | 改为通过 SDK 客户端列出工具来断言 | 改写 `test_mcp_tools_are_registered` 和 `test_mcp_tool_accepts_cursor` |
| D-04 | `monkeypatch.delenv` 改为 `vi.stubEnv` | 测试工具不同，语义相同 | `test_missing_secret_env_fails_loudly` |
| D-05 | Python 侧已知缺陷：`poc/pyproject.toml` 没有声明 `mcp` 依赖 | 按冻结纪律不修；CI 显式安装并固定版本。TS 版的 package.json 依赖声明完整 | 无需测试 |
| D-06 | Ajv 的 format 处理（D-01 的实现细节） | contract 包的 Ajv 不加载 ajv-formats，并关闭 format 校验，保证 strict 模式下编译不报错；不复用 MCP SDK 自带的 ajv / ajv-formats 实例 | 与 D-01 共用：格式错误的 date 字符串不被 schema 拦下（已对抗验证：开启 format 校验会在编译期报 unknown format） |
| D-06a | Ajv strict 关闭 `strictRequired`、`strictTypes` 两条子规则 | `specs/capability.schema.json` 在 `allOf/then` 中用 `required` 引用父级属性，且 `properties` 处省略了 `type: "object"`。这两种写法合法，但会被 Ajv 的这两条子规则判为 schema 自身写错；`specs/` 不可改，因此只关这两条，其余 strict 检查保留。Python jsonschema 本身不做这类检查 | 契约测试全部通过即可覆盖。**第 2 轮评审确认：这两条只影响 schema 编写期的检查，不影响实例校验，契约不会因此被放宽；在 schema 层面仍比 Python 严格** |
| D-07（预留） | 第 5 步：MCP SDK 如果在 MCP 层做了 Python FastMCP 没有的入参或出参校验（例如 format） | 到时登记并配测试，防止悄悄违反 D-01 | 第 5 步补充 |
| D-08 | `CapabilityContract` 构造时深拷贝并深度冻结 | 比 Python `dataclass(frozen=True)` 更严格：Python 只冻结字段绑定，内层 dict 仍可修改，且会引用调用方传入的对象。TS 版内层同样不可修改，并与调用方对象脱钩。`summary().input_schema` 返回冻结引用，修改它会显式抛出 TypeError | 第 3 步前补：修改原对象不影响契约；修改 raw 内层抛错 |
| D-09 | 访问器命名：TS 用 camelCase（如 `capabilityId`、`codeModeExposed`），`summary()` 输出和契约字段保持 snake_case 线格式 | TS 惯例；对外的线格式不变，返回给模型的内容与 Python 一致 | 现有测试覆盖 |
| D-10 | 校验报错的文案与细节 | 两边只要求以下内容等价：violations 的 path 列表及排序、违规数量（已过滤 Ajv 的 `if` 附带错误）、validateInput 的 `field` 与 `capability_id`。以下差异接受：message 文案（Ajv 与 jsonschema 各用各的英文）；`additionalProperties` 有多个多余键时 Ajv 每个键报一条、jsonschema 合并为一条；入参有多处错误时，报出的第一条可能不同 | 22 个用例的路径黄金测试（期望值由本机 jsonschema 生成）+ 1 条多余键用例，断言当前行为 |
| D-11 | 适配器 `execute` **必须返回 Promise**；网关在 await 之后再检查一次耗时，超过 `timeout_ms` 按 UpstreamUnavailable 处理并审计为 failed | 第 3 轮评审指出：原先允许同步返回时，TS 比 Python **更弱**，不是"同类"。Python 超时到了调用方按时拿到错误，只是线程还在后台跑；TS 同步适配器会阻塞事件循环，计时器触发不了，调用方要等适配器跑完且结果被标为 succeeded，整个进程的用户同时卡住。旧系统常见同步驱动（ODBC、同步 SQLite 等），必须放进 worker_threads 或子进程。**副作用（已接受）**：边界附近的调用比 Python 更容易判为超时（例如上限 100ms、实际 100.5ms 返回），方向是宁可报超时也不标成功 | D-02 超时中止；适配器忙等超过 timeout 时调用方收到 UpstreamUnavailable；超时后才 reject 不产生 unhandledRejection |
| D-12 | input_schema 在注册时用 Ajv strict 预编译：含未知关键字（如 `x-unit`）或非法 `type` 的契约在 TS 注册时被拒为 InvalidContract | Python 会接受，之后在运行期报 500。**决定：维持严格**，发布期拒绝比运行期失败更安全；契约编写规范里写明 input_schema 只能用标准 JSON Schema 关键字 | 锁定当前行为：含未知关键字时注册被拒 |
| D-13 | 令牌和游标三段（或两段）必须匹配 base64url 字符集 `^[A-Za-z0-9_-]+$`，否则拒绝 | Node 的 `"ascii"` 编码会截掉高位字节，非 ASCII 字符可以与 ASCII 字符得到相同的签名输入，导致令牌可变形；Python 会抛未捕获的 UnicodeEncodeError。TS 改为显式拒绝，更干净 | 同低字节的非 ASCII 字符替换后被拒（令牌、游标各一条） |
| D-14 | ERP 日期只接受 `YYYY-MM-DD` | Python 3.11+ 的 `date.fromisoformat` 还接受 `20261101`、`2026-W48-1` 等格式；TS 更严，属 fail-closed | 现有业务规则测试 |
| D-15 | policy 的数据维度值只接受 string 或 string[]，其余一律拒绝 | policy 在入参校验之前运行，看到的是未经校验的模型参数。Python 会抛 TypeError，或把 dict 当成键集合处理；TS 原先会用 `String()` 强转，可能命中授权值。改为 fail-closed；`in` 改为 `Object.hasOwn`，避免命中原型链 | 非字符串维度值被拒 |
| D-16 | 审计时间戳格式：TS 为 `toISOString()`（毫秒，`Z`），Python 为 `isoformat()`（微秒，`+00:00`） | 迁移期接受；审计落盘或跨语言对账前统一 | 无 |
| D-17（第 5 步预留） | TS 的 MCP 服务经由 GatewayPort 调用；Python server.py 绕过网关直接调适配器（那条路径没有超时、没有审计） | 有意偏差：所有调用都走同一条鉴权、超时、审计路径 | 第 5 步补充 |
| D-18 | 令牌 `exp` 不是有限数字时：TS 抛 Unauthorized（401），Python 抛未捕获的 ValueError（500）。另外两处也是 TS 更严：数字字符串 exp（如 `"9999999999"`）Python `int()` 接受、TS 拒绝；小数 exp Python 截断取整、TS 按浮点比较 | 两边都拒绝异常值；TS 按"过期"处理，错误类别更准确，属 fail-closed | `exp` 为 `"x"`、缺失、`null/true/{}/[]` 均被拒，另有正常令牌对照；第 5 步补 `"exp":1e400` 原始载荷用例 |
| D-19 | canonical JSON 遇到 `undefined`、函数、symbol、bigint 时抛 TypeError；`JSON.stringify` 会静默丢键。**第 5 步补齐**：原型不是 `Object.prototype` 或 `null` 的对象（Date、Map、Set、类实例，当前会输出 `{}`）以及稀疏数组（当前输出非法 JSON），同样抛 TypeError | 丢键或塌缩会让不同请求得到同一个指纹，削弱幂等冲突检测；从 JSON.parse 来的入参不会出现这些值 | canonical 测试 |
| D-20（已知差异） | 数值规范形式与 Python 不同：`1`/`1.0`；`-0.0`（TS `0`）；`1e16 ≤ \|x\| < 1e21`（TS 整数形式，Python `1e+16`）；`1e-7 < \|x\| < 1e-4`（TS `0.00001`，Python `1e-05`）；指数位数（TS `1e-7`，Python `1e-07`）；`1e400`（TS `null`，Python `Infinity`）；**超过 2^53 的整数在 TS 内部会碰撞**（两个不同的值得到同一个指纹）。**已可达**：crm 的 `expected_version` 为 integer 且没有 maximum，`1.0`、`1e16`、大整数都能通过两边 schema 并进入幂等指纹 | 目前指纹不跨语言比对，不阻断。**V1.2 前必须处理**：给整数参数规定 `maximum ≤ 2^53-1`，或规定数值的规范形式 | 无（注释已写入 canonical.ts） |
| D-21（第 5 步） | MCP 层不用 zod 解析入参：用底层 `Server` + `setRequestHandler(CallToolRequestSchema)`，tools/list 返回契约原始 JSON Schema，入参原样交给 `GatewayPort.invoke`，由 Ajv 统一校验 | zod v4 的 `z.object` 默认剥掉未知键，会抹掉 `additionalProperties:false` 的拒绝语义，还可能做类型转换或补默认值，违反 D-01/D-07 | 第 5 步：多余键被拒；`__proto__` 键被拒；字符串形式的数字不被转换；不做 format 校验 |
| D-21 补充（第 5 步实测） | 已读 SDK 1.32.2 源码确认：底层 `Server` 只用 `z.record(z.string(), z.unknown())` 检查 `arguments`，不剥键、不转换、不做 format 校验；高层 `McpServer.validateToolInput` 才会返回 zod 改写后的数据，因此不用它。**实测发现**：`z.record` 用普通对象装配结果，顶层 `__proto__` 键在到达 handler 之前就被静默丢掉，所以"`__proto__` 键被拒"只能在 HTTP 层做：`parseJsonStrict` 用 reviver 拒绝任意层级的 `__proto__`。**约束：以后新增任何传输方式（stdio、内存等）都必须补上同等的原始报文检查** | `mcp_request_shape.test.ts`、`mcp_http.test.ts` |
| D-22 | 幂等键是传输层参数：只对有副作用的能力注入到 tools/list 的 input_schema，交给网关前剥离；只读工具的 schema 与契约原文逐字节相同 | Python 把它当普通工具参数；但它不属于业务契约，留在参数里会被 `additionalProperties:false` 拒掉，放宽 Ajv 又会污染"参数即契约" | 注入、剥离、非字符串被拒；只读 schema 原文一致 |
| D-23 | 不再在 MCP 层补 `page_size` 默认值 | Python FastMCP 从函数签名得到 `page_size=30`；TS 只传契约声明的参数。适配器内部仍有 `?? 30`，行为一致，但模型看到的 schema 里没有默认值 | e2e |
| D-24 | `list_capabilities` 是控制工具，没有对应契约；入参 schema 为 `{}` 且 `additionalProperties:false` | 与 Python 相同 | e2e |
| D-25 | 每个请求新建 Server 与 Transport，归属逐请求解析，不按会话缓存 actor | 对应第 5 步预备要求 ⑧；开销可忽略 | HTTP 层测试 |
| D-26 | `PORTICO_GATEWAY_SECRET` 至少 16 个字符，否则拒绝启动 | Python 只检查非空；fail-closed 收紧 | 进程级退出码 1 测试 |
| D-27 | 默认监听 `127.0.0.1`（Python 为 `0.0.0.0`） | 归属头没有签名，网络隔离才是真正边界；需要对外时显式配置 | 无 |
| D-28 | 适配器超时后才 reject 的业务错误，也按超时（UPSTREAM_UNAVAILABLE）报告 | D-11 reject 分支复核的副作用；"超时优先"可防止调用方把超时当作明确失败去重试。**已接受**（2026-11-30） | D-11 reject 分支测试 |
| D-29 | 组头 CSV 中引号外出现 CR/LF 时，TS 直接抛 Unauthorized；Python `csv.reader` 抛 `csv.Error`（非 PorticoError，即 500） | 经 HTTP 不可达（头值不能含 CR/LF），但 `parseGroups` 是导出 API，显式拒绝属于 fail-closed。**第 6 轮复核发现代码尚未实现，第 6 步补上** | 第 6 步补锁定用例 |
| D-30 | 受关注的头（5 个 `x-obot-*` 加网关密钥头）重复出现时返回 HTTP 400；Python/Starlette 取第一个值 | 两个值不一致时，合并或取第一个都可能被利用 | `mcp_http` raw socket 用例 |
| D-31 | 受关注的头长度超过 2048 时返回 Unauthorized，且先于密钥比对；Python 不限长度 | 防 DoS | 第 6 步补 |
| D-32 | HTTP 层三项收紧：请求体上限 1MB（400）；任意层级出现 `__proto__` 键（400）；非 `/mcp` 路径（404）。Python 都没有 | `__proto__` 在 SDK 的 zod 解析中会被丢掉或替换原型，只能在原始报文层拦截 | `mcp_http` |
| D-33（已知等价缺口） | initialize、tools/list 和 GET SSE 不校验网关密钥；tools/list 也不按调用人过滤。与 Python 相同 | 等价移植。**本轮在 HTTP 层先对所有请求校验网关密钥**（不改变 tools/list 的过滤语义）；按调用人过滤排进 V1.2 | HTTP 层测试 |
| D-34 | 幂等键格式由网关强制：长度 1–128，字符集 `[A-Za-z0-9._:-]`；注入的 schema 加上同样的约束；契约若声明 `idempotency_key` 字段则注册失败。三处取自同一份 `idempotency.ts` | 幂等键由模型填写，必须有上限和字符集限制；与持久化设计的 `length BETWEEN 1 AND 200` 相容 | `gateway.test.ts`、`mcp_config`；注册期拒绝与 `server.ts` 二次拦截的测试第 6 步补 |
| D-35 | `list_capabilities` 收到多余参数时返回 VALIDATION_ERROR（Python 静默忽略）；`PORTICO_PORT` 只接受 1–65535 的十进制整数，`0`、`0x1f90`、`1e3`、空串都拒绝（测试用的随机端口走 `startMcpServer({port:0})` 参数，不受影响）；共享测试夹具并入 `@portico/runtime/test-support` 子路径导出，删除独立的 test-fixtures 包，以消除 workspace 循环依赖（`src/` 自身不引用该子路径） | 与 schema 自洽、fail-closed；pnpm 对 peer 形态仍报循环依赖 | `mcp_config.test.ts`；`pnpm install` 无 cyclic 告警 |
| D-36 | 令牌 `sub` 必须是非空字符串：数字 `sub` 被拒（Python 用 `str()` 接受并转成字符串） | 类型宽松会让 `["U-1001"]` 或 `1001` 这类值映射到真实用户；需要有效签名才能利用，fail-closed | `p04` 新增 3 条 |

## 7. 测试移植清单（共 97 项）

| Python 测试文件 | 项数 | 优先级 |
|---|---|---|
| `test_contract.py` | 30 | 第 1 批 |
| `test_p01_data_isolation.py` | 4 | 第 2 批 |
| `test_p02_no_privilege_accumulation.py` | 5 | 第 2 批 |
| `test_p04_identity_not_forgeable.py` | 10 | 第 2 批 |
| `test_p06_bypass_and_enumeration.py` | 5 | 第 2 批 |
| `test_write_semantics.py` | 8 | 第 2 批 |
| `test_erp_pagination.py` | 12 | 第 3 批 |
| `test_mcp_attribution.py` | 12 | 第 4 批 |
| `test_mcp_e2e.py` | 11 | 第 4 批 |

注：其中 26 项（2026-11-26 新增）在 Python 侧只在云端用简化运行器跑过，94/97 通过。**动工前先在本地跑一次 `python -m pytest`，确认 Python 基线全部通过**，否则迁移就没有可靠的对照。

## 8. 步骤与工期（估算，1 人，有 AI 辅助）

| 步 | 内容 | 估算 |
|---|---|---|
| 0 | 本地确认 Python 基线 97/97；打 tag `poc-python-final` | 0.5 天 |
| 1 | 搭建多包仓库：TS strict、Vitest、ESLint、CI | 0.5 天 |
| 2 | `@portico/contract` + 第 1 批测试 | 0.5–1 天 |
| 3 | 身份、策略、注册中心、网关 + 第 2 批测试 | 1–1.5 天 |
| 4 | mock 适配器与翻页游标 + 第 3 批测试 | 0.5–1 天 |
| 5 | MCP 服务与 Obot 归属头 + 第 4 批测试；移植 demo 与 smoke 脚本 | 1 天 |
| 6 | 验收（§9）；删除 `poc/`；更新文档 | 0.5 天 |
| | **合计** | **约 4.5–6 天** |

这项工作与 M0（自家系统盘点）**并行**，可能延伸到第 2 周初；M1 直接在 TS 版上开工。

## 9. 验收标准

全部满足才算迁移完成：

1. 97 项测试逐一移植，名称一一对应，并全部通过；§6 中新增的偏差测试也通过。
2. 两个实现读取的是**同一份、未改动的** `specs/`。
3. smoke 脚本能用真实的 MCP 客户端连上 TS 版服务，列出工具，完成一次带身份的调用和一次被拒的越权调用。
4. 在 CI 中运行 TS 测试。
5. 删除 `poc/`（git 历史和 tag `poc-python-final` 仍保留）；README、poc 说明和 V1.2 规划同步更新。

## 10. 风险

| ID | 风险 | 缓解 |
|---|---|---|
| R-21 | 迁移引入细微的行为偏差，尤其在签名、规范化 JSON 和日期处理上 | 先移植测试再移植实现；偏差必须登记；§5 的"容易出错的细节"逐条加测试 |
| R-22 | 迁移期间被拉去顺手加功能，导致拖期 | §2 第 2 条纪律；新功能一律开 issue，排到迁移之后 |

## 11. 动工记录与决策

| 日期 | 事项 | 结论 |
|---|---|---|
| 2026-11-26 | 第 0 步：Python 基线 | ✅ 本地 `python -m pytest` 97/97 通过，逐文件项数与 §7 一致；poc/ 未做任何修复 |
| 2026-11-26 | 第 1 步：多包仓库骨架 | ✅ 已搭建（pnpm 10.28.0、strict + noUncheckedIndexedAccess + exactOptionalPropertyTypes、类型感知 ESLint、Vitest projects、CI 同跑 pytest 与 TS）。评审结论：**有条件通过**，3 个阻断项（提交并打 tag、导入约定、Node 版本）在第 2 步开工前修正 |
| 2026-11-26 | 第 0 步收尾 | ✅ 提交 `653dc86`（基线 + V1.2 文档），tag `poc-python-final` 指向该提交；未 push |
| 2026-11-26 | 第 1 步修正（评审 B1–B3 及非阻断项） | ✅ 提交 `c7f46eb`：tsconfig 为 nodenext + erasableSyntaxOnly + allowImportingTsExtensions + rewriteRelativeImportExtensions + noEmit；`pnpm smoke:node` 在 Node 24.18.0 上跨包导入成功（pnpm 软链经 realpath 解析后不在 node_modules 下）；`.nvmrc` 为 `26.13.1`（核实为最新 26.x LTS）；CI 矩阵 24.18.0 / 26.13.1，并设 `permissions: contents: read`；Python 依赖固定为 mcp==1.28.1、jsonschema==4.26.0、pytest==9.0.1 |
| 2026-11-26 | 第 2 步：@portico/contract | ✅ 提交 `a7fbf50`：errors、contract、validateInput 已移植；29 项测试与 pytest 逐一同名（22 个中文用例名经脚本逐字比对一致），外加 D-01 偏差测试；`test_registry_rejects_silent_overwrite` 推迟到第 3 步（runtime 测试，名称不变）；typecheck / lint / test（35）/ smoke 全部通过；Python 仍为 97/97 |
| 2026-11-27 | 第 2 轮评审 | **有条件通过**。第 1 轮的 B1–B3 及两项非阻断项全部关闭。新阻断项两个，第 3 步前修正：**B2-1** violations 与 Python 不等价（Ajv 每个 `if/then` 失败会附带一条 `if` 错误；排序用了随 locale 变化的 localeCompare；JSON Pointer 未反转义）；**B2-2** `toJSON(traceId)` 会被 `JSON.stringify` 误调用，改名 `toDict`。同时修正：`requiresDataScope` 缺失时会默认放行，改为抛错；validateInput 改 `allErrors:false`（入参不可信）并补测试；注册时预编译 input_schema；开启 `noPropertyAccessFromIndexSignature`。评审更正了自己第 1 次运行的结论：contract.ts 中实际有 24 处 `as` 类型断言（不止 `as const`），无 any、无非空断言 |
| 2026-11-27 | 第 3 步计划调整 | mock ERP/CRM 适配器提前到第 3 步完整移植（第 2 批测试依赖它们）；为避免包之间循环依赖，依赖 mock 的集成测试放在 `examples/mock-legacy/test`，纯单元测试留在 runtime |
| 2026-11-30 | 第 2 轮阻断项修复（B2-1 / B2-2） | 提交 `6d88be9`、`dccc48b`（Claude Code 自报，待本地校验）。**实测**：修复前 22 个负例里有 **13 个**的 path 列表与 Python 不一致（评审推断 12 个，量级属实）；原因全部是 Ajv 每个 `if/then` 失败多报一条 `<root>` 的 `if` 错误。过滤 `keyword === "if"`、逐段排序（数字段按数值、其余按码点、前缀短者在前）、JSON Pointer 反转义之后，22/22 完全一致（含顺序）。排序与反转义另加两条用例覆盖：`examples/9` 与 `examples/10` 的顺序、键名含 `/` 与 `~` 时的路径还原。`toJSON` 改名 `toDict`，回归测试断言类上不存在 `toJSON` |
| 2026-11-30 | 第 2 轮其它评审意见 | 提交 `6d88be9`（待本地校验）：`requiresDataScope` 缺失/非布尔改为抛错；`resultVisibility` 已暴露却缺失时抛错、`versionTuple` 非三段数字抛错；validateInput 用独立 Ajv 实例（`allErrors:false`）并带 `cause`；D-08 加 `Object.isFrozen` 短路与两条测试；`noPropertyAccessFromIndexSignature` 开启；修正测试名格式注释 |
| 2026-11-30 | 第 3 步：runtime 与 mock 适配器 | ✅ 提交 `56be799`（加上 `dccc48b` 的补充测试）。已移植 errors（只重导出）、identity、policy、registry、gateway、adapter、mock ERP/CRM 与翻页游标。第 2 批 32 项 + `test_registry_rejects_silent_overwrite` 共 33 项，测试名已由 Quick 逐个核对，与 pytest 一一对应，拆在 `packages/runtime/test`（10 项）与 `examples/mock-legacy/test`（23 项）。**本地最终校验（补跑）**：typecheck / lint 通过；`pnpm test` 159 项通过（contract 103、runtime 33、mock-legacy 23）；smoke 通过；Python 97/97。**跨语言实测**：① 同一 `cursor_key` 下 TS 与 Python 的翻页游标逐字节一致（游标 body 与 Python 一样按字面量键序序列化，绑定摘要用递归排序的 canonical JSON）；② 令牌双向互认：Python 签发的 TS 能认证，TS 签发的 Python 也能认证；③ 适配器在超时之后才 reject 不会产生 unhandledRejection。第 3 轮评审进行中 |
| 2026-11-30 | 适配器 `execute` 的返回形态 | 允许同步返回值或 Promise：Python 版适配器都是同步的，等价移植不必把每个适配器改成 `async`。代价与 Python 相同：同步适配器会阻塞事件循环，网关无法抢占；慢适配器应实现为 `async` 并响应 `ctx.signal`（D-02）。登记为 D-11，第 3 轮评审确认 |
| 2026-11-30 | 流程问题 | Claude Code 在本轮修改了 docs/ 与 README（指令要求由 Quick 负责），并把日期写成 2026-11-27、把第 3 步标为已完成。已由 Quick 更正。后续指令中重申：不得修改 docs/ 与 README |
| 2026-11-30 | 第 3 轮评审 | **有条件通过**，没有导致越权的实现错误。安全关键路径逐项核对通过：签名输入与常数时间比较、过期边界、权限每次重新解析、fail-closed、显式越权报错、发现即鉴权、隐藏与不存在同一消息、先鉴权再校验入参、游标先验签再解析。**第 4 步首个提交须关闭**：C3-1 令牌与游标的字符集（D-13）；C3-2 `exp` 非数字时会被当作未过期（fail-open），改为按过期处理；C3-3 "先鉴权再校验入参"测试空转，改用能发现但会被 policy 拒绝的场景；C3-4 纯数字对象键名的排序与 Python 不同（Ajv 区分不了数组下标和数字键名），改为沿数据判断父节点是否为数组；D-11 收紧为强制 async 并在 await 后检查耗时。同时修：policy 类型强转（D-15）、canonical.ts 的 `__proto__` 键丢失与排序问题、游标参数非字符串时的统一报错、"拒绝请求被审计"测试的断言补强 |
| 2026-11-30 | 与 Python 相同的已知缺口 | 迁移期不修（等价移植），**V1.2 真实适配器规范必须处理**：① 幂等流水只按幂等键存，没有按主体隔离，且重放检查在归属校验之前，另一个人拿到同一个键和参数就能得到首次结果；真实适配器应按 `org + sub + capability + key` 做命名空间，并先鉴权再重放。② 入参校验失败、缺幂等键、适配器抛出非 PorticoError 这三种情况不审计 |
| 2026-11-30 | 第 5 步预备要求（第 4 轮评审更正） | ① MCP 服务走 GatewayPort（D-17），不用 zod 解析入参（D-21）；② Obot 网关密钥为空或过短时拒绝启动，比较前先各自 sha256 再常数时间比较；③ 重复的 `x-obot-*` 与 `x-portico-gateway-secret` 头：Node 会用 `", "` 合并，**必须在 HTTP 中间件层**从 rawHeaders 检测并拒绝（SDK handler 拿到的已是合并结果）；④ 组列表解析**与 Python `csv.reader` 默认方言逐例一致**（不是 RFC 4180），黄金向量：`"unterminated,b`→`['unterminated,b']`、`a"b,c`→`['a"b','c']`、`"x" y,z`→`['x y','z']`、`a""b`→`['a""b']`、`"a""b",c`→`['a"b','c']`、`a,,b` 去空后为 `['a','b']`；⑤ `strip()` 手写与 Python 相同的字符集（含 `\x1c-\x1f`、`\x85`、`\xa0`，JS `trim()` 不剥前两类）；⑥ 头值保持 latin1 解码，与 Starlette 一致；⑦ 组策略映射用 `Map`，避免 `__proto__`、`constructor` 等组名命中原型；⑧ 归属逐请求解析，不按 Streamable HTTP 会话缓存 actor；⑨ 默认只监听内网或本机地址；限制 user-id 与组头长度；⑩ authenticate 入口先判断 `typeof token === "string"`，`sub` 要求为 string；⑪ e2e 比较 ERP 输出时注意 `amount_cny` Python 为 `1200.0`、TS 为 `1200`；⑫ **MCP SDK 源码位于 pnpm 全局存储，在允许的文件夹之外，第 4 轮无法核实 D-07**，第 5 步由 Claude Code 在本地读 `dist/esm/server/mcp.js` 与 `shared/protocol.js` 并贴出关键段落 |
| 2026-11-30 | 测试映射补充 | `test_p02`、`test_p04` 各拆成两个 TS 文件：身份与目录层放 `packages/runtime/test`，适配器与网关层放 `examples/mock-legacy/test`，测试名不变。两份 `makeDirectory` 夹具需守卫一致。7 条 policy 单元测试是 TS 独有，不计入 97 项 |
| 2026-11-30 | 第 3 轮前置项 | ✅ 提交 `5dbc8fc`（Quick 已核对：工作区干净，poc/、specs/ 无改动）。C3-1：令牌与游标验签前校验 base64url 字符集，漏洞先复现再修复（`Buffer.from("AŁ","ascii")` 与 `"AA"` 字节相同）；C3-2：`exp` 非有限数字按过期处理（D-18）；C3-3：改用"可发现但被 policy 拒绝"的场景，**反向探针证实**把网关顺序调反后测试失败；C3-4：排序沿数据逐段判断父节点是否为数组，期望值由本机 jsonschema 生成；D-11 收紧为强制 async 并在 await 后复核耗时；D-15 policy 只接受 string/string[]，`in` 全改 `Object.hasOwn`（含 identity.ts）；canonical.ts 改为手写序列化：码点排序、整数形式键名不被 JS 引擎提前、`__proto__` 不丢失，7 组用例与 Python 逐字节相同，绑定摘要与游标不变（D-19、D-20） |
| 2026-11-30 | 第 4 步：翻页游标 | ✅ 提交 `9338c6d`：`test_erp_pagination.py` 12 项（含 4 个参数化用例）名称一一对应，放在 `examples/mock-legacy/test`；新增跨语言黄金向量测试（固定 cursor_key、actor 与查询，期望游标由本机 Python 生成后写成常量）。**本地校验**：typecheck / lint 通过；`pnpm test` 211 项（contract 106、runtime 55、mock-legacy 50）；smoke 通过；Python 97/97。**累计移植 74/97**，剩余 23 项为 MCP 层（第 5 步） |
| 2026-11-30 | 第 4 轮评审 | **有条件通过**，无阻断项。第 3 轮前置项全部关闭（C3-1～C3-4、D-11、D-15、hasOwn 替换、canonical、游标统一报错、errors 导出逐个比对、schema 结构守卫、D-12、审计断言）。**黄金向量已独立复现**：评审在设备上直接执行 poc 的 `mock_erp.py` 原文，并按算法手工计算，两种方法得到的 next_cursor 都与测试常量逐字节相同，确认常量来自 Python。canonical 的字符串转义经 Python 实测与 ES2019 `JSON.stringify` 规则一致；数值差异见 D-20 |
| 2026-11-30 | 第 5 步首个提交须完成（第 4 轮条件） | ① 补强 4 条翻页测试（与 Python 版同样可能空转，属对 Python 测试的加强）：`[region]` 等参数化用例、tampered、another_instance 均先断言 `cursor` 非 null，并断言 message 为 CURSOR_ERROR；malformed 用例再断言审计条数不变、message 不含"游标无效"；② erp `#binding` 改用 `Object.fromEntries`（`query[key]=value` 会吞掉 `__proto__`），区域排序改用码点比较；③ D-11 在 reject 分支也复核耗时，并补 `@ts-expect-error` 同步适配器的类型层测试；④ policy 显式拒绝空数组 `[]`；⑤ 补 `"exp":1e400` 原始载荷用例；⑥ 黄金密钥实为 33 字节，改正命名，并加一个非 ASCII 区域名的黄金向量；⑦ D-19 补齐非普通对象与稀疏数组；⑧ C3-3 测试补断言审计 reason 含"超出授权范围"；⑨ 可选：契约 input_schema 的结构守卫 |
| 2026-11-30 | 第 5 步遗留 | 两份 `makeDirectory` 夹具（runtime 与 mock-legacy）仍是复制关系，需加一致性守卫或抽成仅 dev 依赖的测试工具包 |
| 2026-11-30 | 数据库（用户决定） | 本地 PostgreSQL **只用于 Portico 自身的持久化**（审计、幂等），**在迁移第 5、6 步完成之后实施**；迁移期间仍用 mock 数据，保持与 Python 的对照基准。业务数据仍归旧系统（ADR-004），Portico 不直连 ERP 库。设计见 [持久化设计](Portico-持久化设计-2026-11-30.md)，其中解决了第 3 轮评审的两个已知缺口（幂等按调用人隔离、三类失败补审计）以及 D-16。连接串只从环境变量 `PORTICO_DATABASE_URL` 读取，不入库；迁移的第 5、6 步不连接数据库 |
| 2026-11-30 | 第 4 轮条件 | ✅ 提交 `1ec2645`：①–⑨ 全部完成。翻页测试加强经**反向探针**验证：让 `next_cursor` 恒为 null 后，14 条里 12 条失败，通过的 2 条本就不依赖游标。黄金密钥更名为 `portico-golden-cursor-key-33bytes`，新增非 ASCII 区域向量，两条均由 Python 生成并逐字节相等。夹具遗留项：抽成仅 dev 依赖的私有包 `@portico/test-fixtures`（消除而非仅发现不一致，不进生产依赖图） |
| 2026-11-30 | 第 5 步：MCP 服务与 Obot 归属头 | ✅ 提交 `283ea5d`：`runtime/src/integrations/obot.ts`、`runtime/src/mcp/{server,http,main}.ts`、`scripts/{demo,mcp-server,smoke-mcp}.ts`。`test_mcp_attribution.py` 12 项（runtime）与 `test_mcp_e2e.py` 11 项（mock-legacy）名称一一对应。另有 CSV 黄金向量 11 例（期望值由本机 `csv.reader` 生成）、HTTP 层 14 项（含 raw socket 重复头）、请求形态 10 项。**本地校验**：typecheck（含 scripts）、lint 通过；`pnpm test` 298 项（contract 107、runtime 88、mock-legacy 98、test-fixtures 5）；smoke:node、**smoke:mcp**（真实 MCP 客户端经 streamable HTTP：工具列表、带身份调用成功、越权被拒、无密钥被拒）、demo 均通过；Python 97/97。**累计移植 97/97**。CI 尚无真实 GitHub Actions 运行记录（未 push） |
| 2026-11-30 | 持久化设计待拍板事项（用户授权 Quick 决定） | 第 10 节 1–4 项全部按建议接受：幂等由网关统一处理；只读操作审计 fail-closed；写操作记 attempt + outcome 两条审计；幂等记录保留 24 小时 |
| 2026-11-30 | 第 5 轮评审 | **有条件通过**。核心信任链成立：密钥 sha256 后常数时间比较、rawHeaders 层拒绝重复头、`__proto__` 拒绝、组策略用 Map、`customer_owner` 只取本人、所有工具调用都经 GatewayPort。实测：CSV 41 组中 38 组与 `csv.reader` 一致，其余 3 组是引号外 CR/LF（D-29）；`pythonStrip` 枚举全部码点，与 `str.isspace()` 零差异；两条黄金向量由 Python 重算一致。**阻断项 B5-1**：`http.ts` 中 `new URL()` 在 try 之外，`void handleRequest()` 没有 catch，`GET //[` 这类请求目标会导致未处理的 rejection，进程退出（推断，须复现）。**测试空转**：D-11/D-28 reject 分支（`LateRejectAdapter` 用非阻塞计时器，新分支根本没执行）、码点排序（向量只含 BMP 字符，分不出两种排序）、D-21 format 用例（传的是合法日期）、只读 schema 用例（自己和自己比）。**未关闭**：预备要求 ⑩（`authenticate` 运行时类型判断、`sub` 须为 string）；D-26 只在读环境变量时检查，构造函数不检查；D-27 中 `PORTICO_HOST=""` 会绑到所有地址。与 Claude Code 汇报不一致的 7 处见评审报告 §2 |
| 2026-11-30 | 第 6 步前置条件（第 5 轮） | ① B5-1：先复现，再修（URL 解析失败返回 400；handler 兜底 catch；close 的 rejection 接 catch），并补回归测试；② D-11/D-28 测试改为"同步忙等后 throw"，用反向探针证明删掉复核分支后测试失败；③ 增补平面字符（U+1F600）与 U+FF5E 的区域黄金向量，由 Python 生成，用反向探针证明改回默认 `sort()` 后测试失败；④ D-26/D-27：长度检查同时放进构造函数，拒绝全空白密钥；HOST/PORT 为空串时按非法处理；端口须为 `^\d+$` 且在 1–65535 之间；补测试；⑤ D-21：用真实 MCP 客户端经 HTTP 发送 `extra:1`、`page_size:"30"`、非法日期，验证到达网关时都未被改写；补 `"\u005f_proto__"` 用例；`runTool` 入口把参数拷到 null 原型对象上，并断言原型；`gateway.ts` 在 effectiveParams 为空时改为拷贝；修正两条空转用例；⑥ 关闭 ⑩；⑦ D-34；⑧ D-33：HTTP 层先校验网关密钥；⑨ CI 的 job 加 `timeout-minutes`，spawn 测试加超时和 kill；⑩ 处理 test-fixtures 的循环依赖，修正 `server.ts:282`、`main.ts:100` 的注释，`erp.ts:106` 补换行，`policy.ts` 注释；⑪ MCP 层的拒绝与错误补结构化日志（不含头值和密钥）。**已知缺口②的范围扩大**：MCP 层的认证失败、重复头、请求体被拒都不审计，留待持久化时一并处理，届时翻转 malformed 用例的"审计条数不变"断言。**SDK 风险**：底层 `Server` 在 SDK 中已标为 deprecated，升级 v2 前须重新评估 D-21 |
| 2026-11-30 | 第 5 轮前置条件修复 | ✅ 提交 `2e5944f`（docs）、`1cfdff8`（32 个文件）。**B5-1 已实际复现**：`GET //[` 让进程以退出码 1 崩溃（`ERR_INVALID_URL`）；修复后返回 400，进程存活，并有回归测试。② ③ 用反向探针验证：删掉 reject 复核分支、把排序改回默认 `sort()`，对应测试都会失败。⑤ 经真实 MCP 客户端加 HTTP 实测：多余键、字符串数字原样到达网关，被 Ajv 拒绝；非法日期穿过网关，由适配器的业务校验拒绝；网关收到的 params 是 null 原型。⑧ 所有 `/mcp` 请求先校验网关密钥，失败 401。⑩ 见 D-35。**门禁**：typecheck、lint 通过；`pnpm test` 335 项（contract 107、runtime 113、mock-legacy 115）；smoke:node、smoke:mcp、demo 通过；Python 97/97 |
| 2026-11-30 | **首次推送到 GitHub** | `Wuchangyue-zh/portico`：main `dcbef14..1cfdff8`；附注 tag `poc-python-final`（→ `653dc86`）已推送。推送前安全检查：`.env` 被 `.gitignore` 命中，从未进入任何提交；全部历史 378 个 blob 按 7 类凭据模式扫描，唯一命中是 `.env.example` 里的占位符。CI [run 46401535352](https://github.com/Wuchangyue-zh/portico/actions/runs/46401535352)：Node 24.18.0、26.13.1 两个 TS job 和 Python job 全绿，首次推送即通过。Quick 决定：Claude Code 列出的 8 处拿不准的地方全部接受，其中第 6 处补日志、smoke 加整体超时、`.env.example` 去掉内网地址，放进下一批小修 |
| 2026-11-30 | 小修并第二次推送 | ✅ `1a834b6`（docs）、`8b48e90`：① `runTool` 的非 PorticoError 分支通过 logger 记一行 `{event:"mcp.internal_error", reason, tool, trace}`，不含 message 和 stack，有测试断言（经真实 HTTP）；② smoke 加整体超时（默认 60s，可用 `PORTICO_SMOKE_TIMEOUT_MS` 覆盖，用于测试），spawn 测试证明超时后进程自行以退出码 1 退出；③ `.env.example` 改为 `<host>` 占位符，历史不改写。按口令字节串扫描全部历史 blob，命中 0。`pnpm test` 342 项（contract 107、runtime 118、mock-legacy 117），Python 97/97。CI [run 46403635119](https://github.com/Wuchangyue-zh/portico/actions/runs/46403635119) 全绿。**遗留**：`list_capabilities` 控制工具的非 PorticoError 分支仍不记日志，并入第 6 步一起补 |
| 2026-11-30 | 第 6 轮复核（`1cfdff8`） | **有条件可以进入第 6 步**，无新阻断项。实测：B5-1 修复完整，两处回写 500 都判断了 `headersSent`；D-33 先验密钥、后检测重复头和读 body，不存在未认证路径能触达 SDK；D-34 三处同源；黄金向量（含 U+FF5E 与 U+1F600）由 Python 重算，逐字节一致；按 UTF-16 码元排序时 binding 会变，所以反向探针成立；CI 在 `1cfdff8` 上全绿；`specs/`、`poc/` 与 tag 完全相同。删除 poc/ 前的条件 C6-1～C6-6 见下一行 |
| 2026-11-30 | 第 6 步执行要求（Quick 决定） | **C6-1**：`8b48e90` 已推送且 CI 全绿，已满足。**C6-2**：`poc/DEPLOY-OBOT.md` 与 `poc/deploy/` 迁到 `docs/deploy/`，改为 TS 启动方式，并写明"D-33 之后 Obot 必须在**所有**请求上注入网关密钥头"。**C6-3**：实现 D-29（引号外 CR/LF 抛 Unauthorized）；补 D-29、D-31、D-34 注册期拒绝与二次拦截的测试；登记 D-36。**C6-4（Quick 决定，不采纳"从 tag 检出继续跑 pytest"）**：tag 内容永远不变，每次 push 都重跑等于重复验证一个常量，不产生新信息。改为删除 CI 的 Python job，新增一个只能手动触发（`workflow_dispatch`）的 `golden-vectors` job：检出 tag，重算黄金向量，并与 TS 测试常量比对。**C6-5**：生成脚本放在 `tools/golden/`（不放 `specs/`），README 写明 `git show poc-python-final:...` 的复现命令。**C6-6**：README、V1.2 规划、Code-Mode 评估同步更新；源码与测试里"对应 poc/…"的注释统一改为 `poc-python-final:poc/…`。另外一并处理第 6 轮列出的 8 处不一致：B5-1 回归用例断言我们自己的 400 响应体和日志 reason；`list_capabilities` 的 INTERNAL 记日志；默认 logger 改写 stderr；修正过时注释（U+FF5E 是 65374、`mcp_request_shape`、`mcp_e2e:206`）；`demo` 加进 CI。logger 抛错时用 try/catch 吞掉，不能让日志拖垮请求 |
| 2026-11-30 | **第 6 步：验收并删除 poc/** | ✅ 提交 `34f197c`（docs）、`3ea1203`（代码与测试）、`2f7da75`（`tools/golden/` 与 CI）、`730aba8`（删除 `poc/` 共 33 个文件，新增 `docs/deploy/`，溯源注释改为带 tag 前缀）。**§9 逐条自检**：① 在 tag 的 worktree 上用 `pytest --collect-only` 收集到参数化展开后的 97 个用例 ID，TS 里同名用例 97 个，缺口 0；§6 偏差测试全部通过；② `git diff poc-python-final -- specs/` 为空；③ smoke 用 SDK `Client` 走 streamable HTTP；④ CI [run 46409501385](https://github.com/Wuchangyue-zh/portico/actions/runs/46409501385)：Node 24/26 两个 job 全绿，各 6 步，含 Demo；手动触发的 [run 46409723239](https://github.com/Wuchangyue-zh/portico/actions/runs/46409723239) 中，golden-vectors job 从 tag 重算，与 `expected.json` 无差异；⑤ `poc/` 已删除，文档已同步。`pnpm test` 共 376 项（contract 107、runtime 141、mock-legacy 128）。D-29 比 Python 更严：行尾 CR/LF 也拒绝。新增取证工具 `pnpm mcp:forensics`，替代 `entry_with_header_log.py`。**未实测**：`docs/deploy/Dockerfile`（本机没有 Docker） |
| 2026-11-30 | 迁移收尾决定（Quick） | ① golden-vectors job 除了手动触发，**在 `tools/golden/**` 或 `ci.yml` 变更时也自动运行**（paths 过滤），防止有人改了 `expected.json` 却没从 tag 重算；② 健康检查靠访问 `/healthz` 拿到 404 来判断，暂时接受，以后加真正的健康检查端点时同步修改 Dockerfile；③ Code-Mode 评估里 `codegen/` 的落点到做 P08 时再定；④ 迁移计划到此结束，以后的变更记录写进各自的设计文档 |
| 2026-11-27 | 待办（第 6 步前） | 删除 poc/ 前，把 tag `poc-python-final` push 到远程（目前只在本地），建议改为附注 tag |
| 2026-11-27 | 待办（M4） | 契约 schema 的默认路径依赖仓库目录结构；若发布到 npm，需把 specs 打进包内，或改为显式配置 |
| 2026-11-26 | ESLint `dot-notation` | 开启 `allowIndexSignaturePropertyAccess`，契约原始字段可写成 `raw["capability_id"]`，便于与 Python 对照；已确认只放宽索引签名的访问 |
| 2026-11-26 | TypeScript 版本 | 采用 **5.9.3**，不用 7.x：typescript-eslint 8.74.0 的 peer 要求 `<6.1.0`。待 typescript-eslint 支持 TS 7 后再升级（用户已确认） |
| 2026-11-26 | 新增依赖 zod、vite | 接受：分别是 `@modelcontextprotocol/sdk` 的必需 peer 和 Vitest 5 的 peer（用户已确认） |
| 2026-11-26 | 代码组织与运行方式（**修订**） | **源码由 Node 直接运行，暂不加构建步骤**：`module`/`moduleResolution` 为 `nodenext`；`erasableSyntaxOnly`（不用 enum、参数属性、带运行时代码的 namespace，错误码用 `as const`）；相对导入带 `.ts` 扩展名，开启 `rewriteRelativeImportExtensions`，将来产出 dist 时由 tsc 自动改写为 `.js`；`exports` 指向 `src/*.ts`。CI 冒烟测试 `pnpm smoke:node` 保证 Runtime 能用 `node` 直接运行（含跨包导入）。**分发形态（dist、npm、Docker）到第 6 步或 M4 再定**；发布到 npm 前必须加构建，因为 Node 不对 `node_modules` 内的 .ts 做类型擦除。此条取代同日稍早"编译到 dist + `.js` 后缀"的决定：评审指出 Node 原生类型擦除已能满足"一条命令启动"，而带 `.ts` 的写法日后加构建时可以被自动改写，迁移成本更低 |
| 2026-11-26 | Node 版本 | 推荐开发版本为 **Node 26 Active LTS**（`.nvmrc` 写完整版本号）；`engines >=24.18.0`，`@types/node ^24`（按最低支持版本写类型）；CI 在 24 和 26 上都跑。依据：Node 24 已于 2026-10-20 进入 Maintenance LTS，Node 26 已于 2026-10-28 成为 Active LTS |
| 2026-11-26 | CI 安全基线 | 显式声明 `permissions: contents: read`；不用 `pull_request_target`；python job 依赖固定版本。M4 前将 actions 固定到 commit SHA，并补齐第三方依赖许可证清单 |
| 2026-11-26 | errors 的位置 | 放在 `@portico/contract`（contract 依赖它，且是最底层的包），`@portico/runtime` 重新导出。偏离 §5 原定的 `runtime/src/errors.ts` |
| 2026-11-26 | 前端隔离 | `tsconfig.base` 只面向 Node；以后 console 包自己覆盖 DOM 与构建配置，只能依赖 `@portico/contract`，不得引入 runtime（避免把 `node:crypto` 打进浏览器包） |
| 2026-11-26 | 包是否 private | 迁移期间保持 `private: true`，防止误发布；是否发布到 npm 在 M4 决定 |
| 2026-11-26 | mock-legacy 包名 | `@portico/mock-legacy` |
| 2026-11-26 | poc/pyproject.toml 缺少 `mcp` 依赖 | 已知缺陷（见 §6 D-05），poc/ 冻结不改；CI 中显式安装并固定版本 |
