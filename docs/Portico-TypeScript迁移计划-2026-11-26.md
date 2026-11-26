# Portico TypeScript 迁移计划

> 日期：2026-11-26 · 状态：**计划，尚未动工**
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
| 运行时 | Node.js 当前 LTS | — |
| 包管理 | pnpm workspaces | 多包仓库 |
| 测试 | Vitest | — |
| JSON Schema | Ajv（2020-12 方言） | Python 版用 jsonschema Draft 2020-12，两边方言一致 |
| MCP | 官方 TypeScript SDK `@modelcontextprotocol/sdk` | 对应 Python 版的 FastMCP；传输方式同为 streamable HTTP |
| 加密 | `node:crypto`（HMAC-SHA256、`timingSafeEqual`） | 不引入第三方加密库 |

## 5. 模块对应关系

| Python（`poc/src/portico_poc/`） | TypeScript | 移植要点 |
|---|---|---|
| `errors.py` | `runtime/src/errors.ts` | 错误码与 `http_status` 保持一致；`to_dict` 改为 `toJSON` |
| `contract.py` | `contract/src/` | 冻结的 dataclass 改为 `readonly` 类型加 `Object.freeze`；`with_status` 返回副本 |
| `identity.py` | `runtime/src/identity.ts` | HMAC 令牌：签名比对用 `timingSafeEqual`，**比对前先确认长度一致**，否则会抛异常 |
| `policy.py` | `runtime/src/policy.ts` | 默认拒绝、fail-closed、越权时显式报错而不是静默缩减范围，逐条对齐 |
| `registry.py` | `runtime/src/registry.ts` | 发现即鉴权；同一 id+version 禁止覆盖 |
| `gateway.py` | `runtime/src/gateway.ts` | 线程池超时改为 Promise 加 `AbortController`（见 §6 D-02） |
| `adapters/base.py` | `runtime/src/adapter.ts` | `ExecutionContext` 增加 `signal: AbortSignal` |
| `adapters/mock_erp.py` | `examples/mock-legacy/erp.ts` | 翻页游标：规范化 JSON 和 base64url 必须与 Python 语义一致（见下文） |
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
