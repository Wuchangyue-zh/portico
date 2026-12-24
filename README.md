<div align="center">

# Portico

**Open-source AI takeover for legacy systems · 开源的旧系统 AI 接管工具链**

*por·ti·co* /ˈpɔːrtɪkoʊ/ —— 柱廊门廊。一座建筑只有一个正门，穿过它，才能抵达里面每一个房间。

`阶段：V1.2 规划修订（提议，待评审）· 鉴权链 mock PoC 已完成 · 尚未接入真实系统 · 尚未公开发布`

</div>

---

## 一句话

有源码或成熟 API 的旧系统（ERP / OA / CRM / 自研），经 Portico **接入、审核、授权**后，员工就能在 AI 办公入口里**以本人身份**把事情办完。管理员通过勾选，决定哪个角色能用哪个能力；数据范围沿用旧系统自己的权限。

**卖点不在模型和聊天界面**，而在三件事：
- **旧系统接得快**：从源码或 API 自动生成能力，再经人工审核；
- **权限不越界**：员工身份直接透传进旧系统，数据范围只认旧系统这一个来源；
- **每次操作可追溯**。

## 它不是什么

| 不是 | 为什么 |
|---|---|
| 又一个大模型或聊天应用 | 模型和入口借用现成的，任何 MCP 客户端都能接 |
| 又一个 MCP 网关 | Runtime 自带最小网关能力，需要时可以接 Obot 或 agentgateway |
| 只会生成工具的代码生成器 | 生成只是第一步；Portico 交付的是带身份、带权限、附回归测试证明的能力 |
| 每一步都要领导审批的工作流 | 不设审批链。写操作初期由员工本人确认，稳定后可改为预授权自动执行 |
| Coding Agent | IT 编码场景不在本版范围内 |

## 四层结构

```text
使用    AI 办公入口         任意 MCP 客户端，或 Portico 参考 Agent（薄，基于现成 Agent 框架）
          │ 员工身份（企业 IdP / OIDC，兼容 MCP EMA、ID-JAG）
控制    Portico Console     角色 × 能力勾选矩阵 · 数据范围展示与验证 · 审计查看
运行    Portico Runtime     单机可起的 MCP 服务：身份校验 · 能力层授权 · 幂等 · 审计
          │ 员工身份透传（签名、短时效）
接入    Portico Connect     源码 / OpenAPI → 能力清单 + 契约草案 → 人工审核 → 适配器 + 身份透传接口 + 权限回归测试
          │
旧系统  ERP / OA / CRM / 自研       数据权限仍由旧系统自己判断
```

## 接入路径

| 路径 | 前提 | 员工身份怎么进入旧系统 |
|---|---|---|
| **A 源码** | 有源码，允许少量改动 | 在旧系统里加一个很薄的身份透传接口：校验 Runtime 签发的短时效令牌，把当前用户设为该员工，原有权限判断照常执行 |
| **B 成熟 API** | API 接受员工本人的令牌 | 标准的代用户调用（OBO / token exchange） |
| C 兜底 | 只有服务账号，且不能改源码 | 适配器在外部复刻权限规则。风险高，必须单独评审并附回归测试 |

## 四条原则

**1. 预授权执行，不设审批链。**
- 只读操作：有权限即执行。
- 写操作：先由员工本人确认后提交；验证稳定的低风险能力，可在控制台改为自动执行。
- 高影响操作：不交给 AI。

**2. 能做 Tool 就不上 Agent。** 确定性的业务操作封装成能力；Agent 只负责理解任务和编排步骤。

**3. 双层授权，服务端硬校验。**
- 能力层：在控制台勾选。没被勾选的能力，**连被发现都不允许**。
- 数据层：由旧系统判断。`user_id`、`tenant_id`、`region` 这类参数，一律不信任模型直接给出的值。

**4. 权限只有一个来源：旧系统。** Portico 不维护第二套数据权限规则（路径 C 兜底除外，且必须附回归测试）。业务事实与最终数据权限归源系统（ADR-004）。

## 自研 vs 复用

| 自研（核心资产） | 复用（可替换） |
|---|---|
| 能力契约规范 | 大模型、Agent 框架 |
| Connect：源码 / API → 契约草案 → 审核 → 适配器 + 身份透传接口 + 回归测试 | MCP 客户端（AI 办公入口） |
| Runtime：身份校验、能力层授权、幂等、审计 | 企业 IdP、MCP EMA / ID-JAG / OBO |
| Console：角色 × 能力勾选、数据范围验证、审计 | 网关：Obot / agentgateway（可选） |
| 各技术栈的身份透传接口模板 | 代码理解与生成工具（legacy2mcp 等，M0 评估） |
| 薄的参考 Agent | — |

明确边界：**协议（MCP）不等于企业能力标准。** Portico 定义的是 MCP 之上的业务元数据约定，包括版本、风险级别、副作用、幂等、数据范围、Owner 与审计策略。

## 当前状态

| 项 | 状态 |
|---|---|
| 产品规划 | ⚠️ V1.2 修订稿已提出，待评审 |
| V1.1 工程文档 | ✅ 保留为历史基线；安全设计、契约规范、ADR-001/003/004/005、P01–P12 仍然有效 |
| 能力契约规范 `specs/capability.schema.json` | ✅ 已落地，含 2 个示例能力、22 条负向校验（含出参结构完整性与 `code_mode` 约束） |
| 鉴权链原型（**mock 实现**） | ✅ P01/P02/P04/P05/P06 在 mock 内通过；支持签名翻页游标。原 Python 参考实现（97 项测试）已冻结在附注 tag `poc-python-final` 上，工作区里的 `poc/` 已删除；同一批 97 项测试已逐一移植为 TypeScript 版并通过 |
| 实现语言 | TypeScript（Node.js，源码由 Node 直接运行）。按 [迁移计划](docs/Portico-TypeScript迁移计划-2026-11-26.md) 完成第 0–6 步：契约、身份/策略/注册中心/网关、mock 适配器与翻页游标、MCP 服务与 Obot 归属头；**97 项测试逐一移植并通过**，`pnpm smoke:mcp` 用真实 MCP 客户端走通完整链路，GitHub Actions 在 Node 24/26 上全绿；`poc/` 已删除，参考实现保留在附注 tag `poc-python-final` |
| Console 管理界面 | ✅ C1–C3 已实施（审计查看、员工与权限入库、管理页面），C4 企业微信扫码登录待对外域名；见 [Console 设计](docs/Portico-Console设计-2026-12-02.md) |
| 企业微信机器人（`@portico/im-bot`） | ✅ 代码完成，只在模拟平台上测过；真实回调待联调；见 [认证设计](docs/Portico-认证设计-2026-12-01.md) §10–§11 |
| Connect / 身份透传接口 | ⏳ 首个真实模块进行中：客服平台管理 API（Node/Koa/MongoDB）的 `kf.hospital.search`；Portico 侧适配器 `@portico/adapter-kf`（委托令牌 + 响应白名单）已接进 `pnpm mcp:serve`（设置 `PORTICO_KF_BASE_URL` 才启用，`pnpm delegation:keygen` 生成密钥，见[部署手册](docs/deploy/README.md) §4.7）；旧系统侧薄接口已写在其仓库 `feature/portico-adapter` 分支（本地，52 项 node:test 通过），待真实数据对照；见 [首个真实模块设计](docs/Portico-首个真实模块-平台管理API-2026-12-24.md) |
| 自家系统验证 | ⏳ 进行中（M0）：同上，尚未连真实数据 |
| 许可证 | ✅ Apache-2.0（见 [LICENSE](LICENSE)、[NOTICE](NOTICE)） |
| 生产代码 | ❌ 无 |

> **证据等级约定（贯穿本项目）**：所有结论都必须注明属于 `官方文档声明`、`实验室实测` 还是 `生产环境已验证`。未实测的候选技术一律写成「待验证」，不得写成「已支持」。在 mock 内通过，只算「实验室实测（mock）」。

## 仓库导航

| 路径 | 内容 |
|---|---|
| [`docs/Portico-规划修订-V1.2-2026-11-26.md`](docs/Portico-规划修订-V1.2-2026-11-26.md) | **当前规划**：开源定位、四层形态、接入路径、权限模型、开源策略、里程碑、风险、待拍板事项与被否决的方案 |
| [`docs/Portico-M0内部验证材料-2026-11-26.md`](docs/Portico-M0内部验证材料-2026-11-26.md) | M0 材料：系统清单、第一个模块与办公任务的选择、权限规则采集（含源码位置）、legacy2mcp 基线检查表 |
| [`docs/Portico-TypeScript迁移计划-2026-11-26.md`](docs/Portico-TypeScript迁移计划-2026-11-26.md) | Python PoC → TypeScript 的等价移植计划：目标结构、选型、模块对应、行为偏差清单、97 项测试移植清单与验收标准 |
| [`docs/Portico-持久化设计-2026-11-30.md`](docs/Portico-持久化设计-2026-11-30.md) | 审计与幂等写入数据库（PostgreSQL 18，包 `@portico/store-postgres`）：表结构、按调用人隔离的幂等流程、超时后结果不确定的处理、数据库角色、迁移与测试。**已实施**：`pnpm db:migrate` 执行迁移，未配置数据库时回落到内存实现；§13 为实施记录与后续事项 |
| [`docs/Portico-认证设计-2026-12-01.md`](docs/Portico-认证设计-2026-12-01.md) | 员工身份怎么进入 Portico：三种认证模式（obot / dev-token / assertion）、企业微信与钉钉机器人、调用人断言、DeepSeek 工具调用；§11 是实施记录（`@portico/im-bot`） |
| [`docs/Portico-Console设计-2026-12-02.md`](docs/Portico-Console设计-2026-12-02.md) | 管理界面设计（**C1–C3 已实施**：审计查看、员工与权限入库、员工 / 权限矩阵 / 能力停用 / 授权模拟 / 回滚页面，`pnpm console:serve`；C4 扫码登录仍为提议）：审计查看、员工与组、权限矩阵、授权模拟、能力紧急停用；数据库作为唯一来源，权限撤销的生效时间，企业微信扫码登录，安全要求与实施顺序 |
| [`docs/Portico-首个真实模块-平台管理API-2026-12-24.md`](docs/Portico-首个真实模块-平台管理API-2026-12-24.md) | 首个真实模块：客服平台管理 API 的身份与数据范围现状、安全发现（给旧系统负责人）、第一个能力 `kf.hospital.search`、旧系统侧最小改动、委托令牌、测试与验收；§8 为实施记录 |
| [`docs/Portico-验收清单-2026-12-24.md`](docs/Portico-验收清单-2026-12-24.md) | 终端对话（`pnpm chat`）验收：准备步骤、10 步检查表、2026-12-23 实测结果、审计核对、已知限制 |
| [`docs/Portico-竞品分析-2026-11-26.xlsx`](docs/Portico-竞品分析-2026-11-26.xlsx) | 国内外 41 个产品的对比（含源码生成类工具）与差异化分析；其中的"建议调整"是当日快照，以 V1.2 为准 |
| [`docs/Portico-工程文档合订本-V1.1.md`](docs/Portico-工程文档合订本-V1.1.md) | V1.1 基线主文档；定位、里程碑与 ADR-002 的底座结论已由 V1.2 取代 |
| [`docs/Portico-软件工程项目文档-V1.1.docx`](docs/Portico-软件工程项目文档-V1.1.docx) | V1.1 基线的 Word 版 |
| [`docs/Portico-研发上下文与决策记录-2026-11-23.md`](docs/Portico-研发上下文与决策记录-2026-11-23.md) | 从最初需求到 V1.1 的完整决策过程，含被否决的方案及原因 |
| [`docs/Portico-Code-Mode迁移评估-2026-11-26.md`](docs/Portico-Code-Mode迁移评估-2026-11-26.md) | MCP Code Mode 对 Portico 的影响：不迁出 MCP，采用客户端侧 Code Mode，作为可选对照实验 |
| [`specs/capability.schema.json`](specs/capability.schema.json) | 能力契约 JSON Schema，所有自研资产的根 |
| [`specs/examples/`](specs/examples/) | 两个示例能力：只读查数（含签名翻页）、低风险写入 |
| [`docs/deploy/`](docs/deploy/README.md) | 部署手册：各组件配置（认证模式、数据库与升级顺序、企业微信机器人、Console、db 模式、接入旧系统）、容器镜像、Obot 接入与归属头取证；**正式环境单机部署步骤**见 [`production.md`](docs/deploy/production.md)（未实测） |
| [`tools/golden/`](tools/golden/README.md) | 跨语言黄金向量的生成脚本与期望值：从附注 tag `poc-python-final` 重算翻页游标，证明 TS 与 Python 逐字节一致 |

> 文档内部沿用的产品代号 **ECAOS** 与本项目的 **Portico** 指的是同一个项目。

## 里程碑（V1.2，估算）

| 阶段 | 核心交付 | 退出条件 |
|---|---|---|
| M0 盘点与基线（第 1 周） | 自家系统清单；第一个模块与办公任务；legacy2mcp 基线；并行完成 TypeScript 迁移 | E1–E6 满足；迁移验收通过 |
| M1 源码路径竖切（第 2–4 周） | 契约、身份透传接口、Runtime、参考 Agent；在真实测试环境跑 P01 / P04 / P06；2 名员工完成真实任务 | 越权 0 次；身份可追溯到旧系统 |
| M2 接入产品化（第 5–6 周） | Connect 半自动化；回归测试自动生成；Console 最小版 | 后续能力接入耗时明显低于 M1 |
| M3 API 路径与第二个系统（第 7–8 周） | 用 ERP API 走路径 B；完成一件跨系统任务 | 第二个系统接入成本更低；越权 0 次 |
| M4 开源就绪（第 9–10 周） | 第三方许可证清单、一条命令启动、示例旧系统、文档 | 外部工程师能按文档独立跑通 |

## 名字的由来

Portico 是古典建筑正立面的柱廊门廊：它是**唯一的入口**，也是**通往内部每一个房间的过渡空间**。

在这个项目里，门廊指的是 AI 与企业旧系统之间必经的那道门：AI 要进入任何一个系统，都得先在这里核对身份、确认授权。

## 许可证

本项目采用 [Apache License 2.0](LICENSE)，版权与名称说明见 [NOTICE](NOTICE)。Apache-2.0 不授予使用 "Portico" 名称或商标的权利。

第三方组件（Obot、agentgateway、legacy2mcp 等）的许可证与本仓库无关，接入前须单独核验。
