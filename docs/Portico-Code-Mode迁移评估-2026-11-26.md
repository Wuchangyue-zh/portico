# Portico × Code Mode 迁移评估

> 日期：2026-11-26 · 适用基线：Portico / ECAOS V1.1 · 关联：ADR-002（Obot 底座）、R-06、P08
> 证据等级沿用本项目约定：`官方文档声明` / `实验室实测` / `生产环境已验证`。本文所有 Portico 侧判断均为**设计推演，待验证**，没有实测。
>
> **V1.2 更新（同日）**：按 [规划修订 V1.2](Portico-规划修订-V1.2-2026-11-26.md)，Portico 只保留一个基于现成框架的薄参考 Agent，员工也可以用任意 MCP 客户端；网关由"Obot 必选"改为"Runtime 自带、Obot 可选"。本文中的"Master Agent"请读作"参考 Agent 或客户侧 Agent"，"Portico MCP Server"即 Portico Runtime。§3 方案 A（客户端侧 Code Mode，Runtime 不做服务端 search/execute）的结论不变。Code Mode 不进入 V1.2 里程碑关键路径，只作为可选对照实验。
>
> **实现语言更新（同日）**：Portico 改用 TypeScript。§5.2 中"生成 Python 桩"改为生成 TypeScript 桩；§6 沙箱选型应改为评估 JS/TS 方案（如 isolated-vm、QuickJS-WASM、UTCP code-mode 一类），表中的 Python 方案仅在客户侧 Agent 用 Python 时适用。以上均为待验证项。

---

## 0. 结论

| 问题 | 结论 |
|---|---|
| Portico 是否需要"从 MCP 迁走"？ | **不需要。** Code Mode 建在 MCP 之上，Portico 的 MCP Server、Capability Contract、Adapter SDK 都不用推倒重来。 |
| 现有架构方向是否被颠覆？ | **没有，而且方向一致。** V1.1 已规定"工具多时按权限动态检索，而非全量塞进上下文"（R-06 / P08），这正是 Code Mode 的第一步"渐进式发现"。 |
| 应该把 Code Mode 放在哪一层？ | **放在 Master Agent 一侧（客户端侧 Code Mode）。** 不要在 Portico MCP Server 上做服务端 Code Mode（search/execute），那样会破坏"双层授权"原则（见 §3）。 |
| 什么时候引入？ | **不放进关键路径。** V1.2 起 M1 专注真实系统上的 P01/P04/P06；Code Mode 只在 M3 作为可选对照实验。 |
| 现在就该做的事 | 1）补全 `output_schema` —— **已完成（2026-11-26）**；2）在 Contract 里增加 Code Mode 暴露策略字段 —— **已完成（2026-11-26）**；3）把 Code Mode 对照组加进 P08 基准 —— 待做，V1.2 中 P08 已降为 P1。 |

---

## 1. 现状盘点：Portico 与 Code Mode 的对应关系

| Code Mode 要素 | Portico 现状 | 匹配度 |
|---|---|---|
| 工具 → 带类型的代码 API | `capability.schema.json` 强制要求 `input_schema` / `output_schema`，可直接生成 Python/TS 桩 | ✅ 高 |
| 渐进式发现 | `list_capabilities` 按调用人权限返回可见能力；未授权能力"连被发现都不允许" | ✅ 高（本身就是带权限的 search） |
| 中间结果留在沙箱 | 尚无。当前每次 `erp_order_search` 的结果（最多 100 行/次）都回到模型 | ❌ 缺失 |
| 隔离沙箱 | 只给 Coding Agent 规划了沙箱（FR-012、OpenHands/Codex），没有"工具编排沙箱" | ⚠️ 部分 |
| 凭据不进入模型或代码 | NFR-007 已要求敏感凭据不得出现在模型上下文 | ✅ 原则一致 |
| 结构化错误便于代码分支 | `_run()` 统一返回 `{status, error.code}`，代码可以直接 `if` 判断 | ✅ 高 |
| 写操作安全语义 | `side_effect`、强制幂等键、`expected_version` 乐观锁 | ✅ 高，但要补"脚本级"约束 |

**判断：** Portico 的"Contract 优先"设计天然适合 Code Mode。缺的主要是**执行沙箱**和**脚本级治理**，这两项是新增，不是重写。

---

## 2. 收益评估：哪些场景值得用

| 场景（来自 MVP） | 典型调用形态 | Code Mode 收益 | 理由 |
|---|---|---|---|
| 单步问数（"华南本月订单多少"） | 1 次调用 | 低 / 负 | 原则 2"能做 Tool 就不上 Agent"仍适用；直接调用更简单、更好审计 |
| **业务问数与报告** | 分页拉明细 → 聚合 → 跨 ERP/CRM 关联 | **高** | `max_rows_per_call=100` 意味着大范围统计要多次分页；在沙箱中聚合后，只把汇总数字交给模型。`erp.order.search` 1.2.0 已提供签名翻页游标 `cursor` / `next_cursor`（2026-11-26） |
| 跨系统低风险写入（批量追加跟进备注） | 查询 → 循环写入 | 中 | 节省 token，但风险也随之放大，需要配额（§4） |
| IT 排障到 MR | 日志检索、过滤 → 代码修复 | 中–高 | 日志体积大，适合先在沙箱里过滤；本身已有 Coding 沙箱，可以复用 |

**额外收益（与 R-09 合规相关）：** `erp.order.search` 的 `data_classification` 是 `confidential`。Code Mode 下明细行留在沙箱内，模型只看到汇总，**发给外部模型的敏感数据量会明显减少**，可作为 R-09 的缓解措施之一。

**需要正视的一点：** MVP 只有 8–12 个能力，工具定义占用的上下文本来就小。因此在 Portico 里，Code Mode 的价值**主要来自"中间结果不回流"，而不是"工具定义瘦身"**。厂商宣传的 98%–99% 节省，在这个规模下不应作为预期；较独立的评测给出的数字是 70–90%，而且针对的是工具多得多的场景。

---

## 3. 关键架构决策：Code Mode 放在哪一层

```text
方案 A（推荐）客户端侧                     方案 B（不推荐）服务端侧
──────────────────────────                ──────────────────────────
Master Agent                              Master Agent
  ├─ 生成代码                                │ 只看到 search / execute
  └─ 编排沙箱（无网络/无凭据）                ▼
        │ 桩函数经 RPC 回到 Master Agent    Obot（只能对 "execute" 一个工具做授权）
        ▼                                   ▼
Master Agent 的 MCP Client（携带用户身份）  Portico MCP Server 内执行代码
        ▼                                     └─ 在服务内部直接调用各能力
Obot（逐能力做第一层鉴权、审计）
        ▼
Portico MCP Server → Adapter（第二层：数据范围）
```

**方案 A 的理由：**
- 沙箱里每一次能力调用，仍然是一次**真实的 MCP tools/call**：经过 Obot 的 Profile 授权和审计，再到 Adapter 做数据范围校验。原则 3"双层授权、服务端硬校验"完全不变。
- 沙箱里没有任何凭据。身份由 Master Agent 的 MCP 连接持有，符合 NFR-007 和"`user_id` 等参数不信任模型给的裸值"的原则。
- 符合 HLD 中"Master Agent 只向 Gateway Port 请求发现和执行"的约束，也不依赖 Obot 是否支持 Code Mode（这一点目前**未验证**）。

**方案 B 的问题：**
- Obot 只能看到 `execute` 这一个工具，第一层"你能不能调这个工具"的授权就失效了，Obot 审计也只记录到"执行了一段代码"。
- 执行代码的进程位于 Portico 服务内部，离 Adapter 和服务账号更近，被注入后影响范围更大。
- 结论：只有当未来 Portico 作为对外 SaaS、需要服务"不自带沙箱的第三方 MCP 客户端"时，才值得重新评估方案 B。

---

## 4. 风险与必须新增的治理

| 风险 | 在 Portico 中的具体表现 | 措施 |
|---|---|---|
| 脚本放大写操作 | 一段循环就能对数百个客户调用 `crm_customer_update_note`。每次调用都"合法"，但累计效果超出了预期 | Contract 新增 `max_calls_per_execution`；带 `side_effect` 的能力默认每次执行限 N 次，超出则按"高风险异常"升级，而不是逐条审批 |
| 高风险能力被编排 | 未来的生产发布、批量删除类能力 | `risk_level = high_impact` 的能力**不暴露给 Code Mode**，只允许直接调用 + 策略升级（与原则 1 一致） |
| 部分成功 | 脚本运行到一半失败，前面的写入已经生效 | 每次执行返回 `succeeded / failed / partial` 清单（与 R-05、Saga 原则对齐）；幂等键由沙箱 SDK 按"执行 ID + 步骤序号"确定性生成，重试时不会重复写入 |
| 间接提示注入 | CRM 备注是用户写的自由文本，可能被读入后影响下一轮生成的代码 | 沙箱默认禁网、禁文件、无凭据；返回给模型的内容做长度和字段白名单；把注入用例加进 P06 |
| 审计链断裂 | 一段脚本对应 N 次调用，难以还原"为什么调用" | 每次调用都带 `execution_id` 和 `trace_id`；保存脚本原文（脱敏）并与审计事件关联 |
| 沙箱资源滥用 | 死循环、超大内存 | 设置执行超时（建议不超过各能力 `timeout_ms` 之和加余量）、内存上限，并新增 `sandbox_exec_*` 指标 |
| 弱模型写不对代码 | 国产或私有化部署的模型代码能力参差 | 保留直接调用作为回退路径；按模型能力开关 Code Mode |

---

## 5. 对现有工件的具体修改建议

### 5.1 `specs/capability.schema.json`

1. **`output_schema` 要求完整到元素级。** 现状：`erp.order.search` 的 `rows` 只有 `"type": "array"`，没有 `items`，生成的桩函数不知道每一行有哪些字段。外部评测显示，在桩里声明返回结构，对较弱模型的成功率影响最高可达 39.5 个百分点。建议对 `type: array` 强制要求 `items`，并新增一条负向校验。
2. **新增可选块 `code_mode`**（示意）：
   ```json
   "code_mode": {
     "exposed": true,
     "max_calls_per_execution": 20,
     "result_visibility": "sandbox_only"
   }
   ```
   - 默认值建议：`read_only` 为 `exposed: true`；`low_write` 为 `exposed: true` 并配较小的 `max_calls_per_execution`；`high_impact` 强制为 `false`。
   - **已于 2026-11-26 落地到 `specs/capability.schema.json`**（见 §5.1 的两项），示例契约升至 1.1.0。

### 5.2 `codegen/`（原计划落在 `poc/`，该目录已在迁移第 6 步删除）

- 新增 `codegen/`：从 Contract 生成类型化桩（含类型和 docstring），每个桩内部只做一件事：通过 Master Agent 的 MCP Client 调用 `tools/call`。参考实现仍可从附注 tag `poc-python-final` 检出。
- 新增测试（TypeScript 版，名称沿用 Python 时代的 `test_p13_*` 约定），断言：
  - 沙箱内调用越权能力，返回值与"能力不存在"一致（复用现有的防枚举文案）；
  - 沙箱内无法读取 `PORTICO_GATEWAY_SECRET` 和任何 `X-Obot-*` 头；
  - 写操作超过 `max_calls_per_execution` 时被拒绝；
  - 重试同一 `execution_id` 不会重复写入。

### 5.3 PoC 计划（P08 扩展）

现有 P08 是"30–100 个 Tool 动态发现：发现正确率、误选率、p95"。建议增加**对照组**：

| 组 | 方式 |
|---|---|
| A | 直接调用 + 全量工具 |
| B | 直接调用 + 按权限动态发现（现方案） |
| C | 按权限发现 + Code Mode（Python 沙箱） |

指标：任务成功率、输入/输出 token、端到端时延、调用总次数、发给模型的明细行数（对应 R-09）。用"业务问数与报告"类任务集，至少覆盖需要分页和跨 ERP/CRM 关联的用例。

---

## 6. 沙箱选型（Python 栈，私有化优先）

| 候选 | 适配点 | 注意 |
|---|---|---|
| 复用 Coding Agent 沙箱（OpenHands/Codex 工作区） | 已在规划中，运维统一 | 太重，冷启动慢；适合 IT 排障，不适合高频问数 |
| Pydantic AI CodeMode（Monty 解释器） | Python 原生，轻量 | 语言子集有限制，需验证对聚合类代码的覆盖 |
| Pyodide / WASM 运行时 | 强隔离，默认无网络和文件 | 需要自己实现桩 → RPC 桥 |
| Anthropic Programmatic Tool Calling（托管容器） | 接入最省事 | 代码和数据在厂商容器内运行，与 R-09（境外模型合规）和私有化部署诉求冲突，**不建议作为默认方案** |

以上都属于"官方文档声明"级别的信息，进入 M3 前需要做实验室实测。

---

## 7. 路线图（嵌入现有里程碑）

| 里程碑 | Code Mode 相关动作 | 是否阻断 |
|---|---|---|
| M1 底座对接 | 不引入。只确认 Obot 下 MCP Client 能稳定传递调用人身份（P04），这是方案 A 的前提 | — |
| M2 能力平台 | 补全 `output_schema`；增加 `code_mode` 字段和 schema 校验；实现桩生成器 | 否（只是 Contract 增强） |
| M3 场景联调 | 在"业务问数与报告"场景试点方案 A；跑 P08 对照组和 P13 | 否；未达标就保持直接调用 |
| M4 验收 | 根据数据决定 Code Mode 是默认开启还是按场景开启 | — |

**退出条件建议（M3）：** 相比 B 组，C 组成功率不下降、token 至少下降 50%，并且 P13 全部通过。否则保留直接调用，不强推 Code Mode。

---

## 8. 一句话

Portico 不用"迁出 MCP"。把 Code Mode 当成 Master Agent 的一种执行模式：让 Contract 先做到适合 Code Mode（补全类型、增加暴露策略），M3 再用数据判断是否开启，同时不动双层授权这条底线。
