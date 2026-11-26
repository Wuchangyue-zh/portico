# Portico PoC —— 鉴权链骨架 + Obot 适配器

> **2026-11-26 起冻结为 Python 参考实现。** Portico 改用 TypeScript，本目录会按 [TypeScript 迁移计划](../docs/Portico-TypeScript迁移计划-2026-11-26.md) 做等价移植，97 项测试是移植的验收标准。迁移期间不再修改本目录；验收通过后删除（git tag `poc-python-final` 保留）。

两件事：
1. 用 mock 把**两层鉴权**跑通并留下可复现证据
2. 提供一个**能被 Obot 以 remote MCP Server 加载**的适配器

```bash
cd poc
python -m pytest          # 97 项测试
python demo.py            # 人可读的鉴权链证据

# 启动适配器并用真实 MCP 协议验证
PORTICO_GATEWAY_SECRET=demo-secret PORTICO_PORT=8099 PYTHONPATH=src \
  python -m portico_poc.mcp_adapter.server &
PYTHONPATH=src python smoke_mcp.py
```

依赖：Python 3.11+、`jsonschema`、`mcp`、`pytest`。鉴权链本身无外部服务依赖。

挂到 Obot 上的完整步骤见 **[DEPLOY-OBOT.md](DEPLOY-OBOT.md)**。

---

## 这个 PoC 回答了什么问题

| 编号 | 问题 | 结论 |
|---|---|---|
| P01 | 两名员工调同一能力，能否只看到各自数据？ | ✅ mock 内成立，重叠 0 行；MCP 协议级也验证过 |
| P02 | 多角色叠加会不会意外放宽权限？ | ✅ 权限为显式并集，缺 `additional_grants` 的写能力不可见 |
| P04 | 调用人身份能否被伪造？ | ✅ 篡改/换密钥/过期令牌均被拒；无网关密钥的归属头被拒 |
| P06 | 绕过前端直调网关能否越权？ | ✅ 被拒，且与"能力不存在"返回同一文案 |
| P05 | 写入的幂等与乐观锁是否可靠？ | ✅ 同键重放零副作用；版本冲突独立报错 |
| — | 翻页游标会不会变成新的越权通道？ | ✅ mock 内成立：换人、改条件、篡改、他实例签发的游标均被拒并审计（2026-11-26 新增，待本地 pytest 确认） |

> 2026-11-26 新增的 26 项测试（契约出参结构与 `code_mode` 约束、翻页游标）是在云端用简化测试运行器跑的：94/97 通过，其余 3 项依赖真实 `mcp` 库或 pytest `monkeypatch`，未能在该环境运行。以本地 `python -m pytest` 结果为准。

## 这个 PoC **没有**回答什么问题

写在最前面，因为这类"骨架跑通了"的成果最容易被误读成"底座选型验证完了"。

| 项 | 状态 |
|---|---|
| Obot 服务端完整启动 | ❌ 卡在 `failed to initialize Docker backend`；本机无 Docker，WSL sudo 需密码 |
| Obot 真实注入归属头 | ❌ 未测，需接上真实 Obot |
| 真实 OAuth / OBO 令牌交换 | ❌ 未测，mock 用 HMAC 模拟签名性质，不是 OAuth |
| 网络层防绕过（mTLS / NetworkPolicy） | ❌ 未测，只做了「必须有网关密钥头」的应用层强制 |
| 并发、超时、限流下的行为 | ⚠️ 超时用线程池模拟，线程无法真正终止，属已知局限 |
| 性能与容量指标 | ❌ 未测，一个数字都没有 |
| 真实 ERP / CRM 的业务规则与数据模型 | ❌ 未测，mock 数据是编的 |

> **结论定位**：证明的是**我们的设计能表达和强制什么**，不是**Obot 能满足什么**。
> 后者要等真实 Obot 跑起来后补测。参见 [DEPLOY-OBOT.md](DEPLOY-OBOT.md) 第 3 节。

---

## 关于 Obot 的实测发现（修正了 V1.1 文档）

读源码 + 本机启动验证得到三条，与 `docs/` 里的 V1.1 描述不一致：

| 发现 | 依据 |
|---|---|
| 默认数据库是 **SQLite**，不是 PostgreSQL | `--dsn` 默认值 `sqlite://file:obot.db?...`，实测建库与迁移成功 |
| 服务端**硬依赖**容器运行时，无「不启用」选项 | `MCPRuntimeBackend` 仅 docker/kubernetes/k8s 三值 |
| **remote MCP Server 能拿到调用人归属头** | `SupportsObotHeaders()` 对 `RuntimeRemote`/`RuntimeContainerized` 返回 true |

第三条最重要：它把「Obot 传不了员工身份」这个风险，收窄成了「Obot 的 **OpenAPI hosting runtime** 传不了」。
结论是**不需要分叉 Obot 源码**——把适配器做成 remote MCP Server 即可。

支持的归属头：`X-Obot-User-Id`、`X-Obot-User-Name`、`X-Obot-User-Email`、`X-Obot-IDP-User-Id`、`X-Obot-IDP-Groups`、`X-Obot-Api-Key-Id/Name`。

**但这些头没有签名**（源码里没有 HMAC），所以适配器必须叠加网关共享密钥 + 网络隔离。

---

## 设计里三个值得单独说明的决定

### 1. 令牌里不放权限

真实 OIDC 常把权限塞进 token claims，签发后到过期前无法收回。
BR-004 要求撤销立即生效，所以这里 token 只有 `sub/org/iat/exp`，
权限每次从目录重新解析。代价是每次调用多一次目录查询（可缓存 + 事件失效）。

对应测试：`test_token_carries_no_permissions`、`test_revocation_takes_effect_immediately`

### 2. 发现即鉴权

能力目录不返回"存在但你没权限"的条目。元数据本身就是信息——
能力名、字段名、枚举值足以还原业务结构。

对应测试：`test_discovery_does_not_leak_unauthorized_capabilities`

### 3. 越权显式请求要报错，不静默缩减

用户查"华北"但只有华南权限时，返回 FORBIDDEN 而不是"自动改成查华南"。
静默缩减会让用户以为"华北没数据"，然后拿这个假结论去做业务判断。

对应测试：`test_explicit_out_of_scope_region_is_rejected_not_silently_shrunk`

### 4. 翻页游标不携带权限，只携带位置

`erp.order.search` 结果超过 `page_size` 时返回 `next_cursor`。游标是 keyset（上一页最后一行的
`order_date, order_id`），不用 offset，翻页期间数据增删不会漏行或重复。

游标里**没有任何权限信息**：每一页的数据范围都按当次调用人重新计算，伪造游标最多改变"从哪行开始"。
同时游标与"调用人 + 可见区域 + 查询条件"绑定并做 HMAC 签名，任何一项变化都返回 `VALIDATION_ERROR`
要求从第一页重查——保证 `total` 和已取到的行始终来自同一次查询。四种不匹配统一用同一句报错，不泄露原因。
`page_size` 不参与绑定，翻页途中可以改。

签名密钥默认每进程随机生成，重启后旧游标失效；**多实例部署时必须共享同一把密钥**（从机密存储加载）。

对应测试：`tests/test_erp_pagination.py`（12 项）、`test_paging_through_mcp_app`

---

## 结构

```
poc/
├── src/portico_poc/
│   ├── identity.py        # 目录 + 令牌签发/校验（权限不进令牌）
│   ├── contract.py        # 契约加载、schema 校验、入参校验
│   ├── registry.py        # 能力注册与"发现即鉴权"
│   ├── policy.py          # 工具级授权 + 数据范围收紧（第一层）
│   ├── gateway.py         # GatewayPort 实现、超时、审计
│   ├── mcp_adapter/       # 挂到 Obot 上的 remote MCP Server
│   │   ├── attribution.py # X-Obot-* 归属头 → Actor（信任入口）
│   │   └── server.py      # FastMCP 工具定义与调用收口
│   └── adapters/
│       ├── base.py        # ExecutionContext / Adapter 协议
│       ├── mock_erp.py    # 服务账号型遗留系统（适配器承担业务鉴权 + 签名翻页游标）
│       └── mock_crm.py    # 支持用户级权限的系统（源系统承担鉴权）
├── tests/                 # 97 项测试，按 P01/P02/P04/P06/归属头/契约/翻页 分组
├── demo.py                # 人可读证据输出
├── smoke_mcp.py           # 真实 MCP 协议级冒烟
└── DEPLOY-OBOT.md         # 挂到 Obot 的操作手册
```

两个 mock 适配器刻意做成相反的极端，用来验证同一个契约能同时表达两种情况：

| | mock_erp | mock_crm |
|---|---|---|
| `actor_propagation` | service_account_with_actor_validation | oauth_delegated |
| `data_scope.enforced_by` | adapter | source_system |
| 谁负责业务鉴权 | 适配器（需更严评审） | 源系统 |

---

## GatewayPort 的替换边界

`gateway.py` 里的 `GatewayPort` 协议只有 `discover` / `invoke` 两个方法。
真实接入 Obot 时，实现换掉、接口不动，Master Agent 与适配器不用改。

这不是过度设计——ADR-002 的退出条件明确写了"身份链无法可信闭环时要能换底座"，
如果业务代码直接调 Obot 私有 API，这个退出条件就没法执行。

---

## 下一步

按 [规划修订 V1.2](../docs/Portico-规划修订-V1.2-2026-11-26.md)，以下各项都会**在 TypeScript 版中实现**，本目录只用于迁移对照：

1. **M0**：从自家系统里选出第一个模块（有源码、有权限逻辑），先用 legacy2mcp 跑一遍基线（材料见 [M0 内部验证材料](../docs/Portico-M0内部验证材料-2026-11-26.md)）
2. **示例旧系统**：把 mock ERP/CRM 改造成带源码、带权限判断、带身份透传接口样例的小应用，作为 Connect 的演示和测试对象
3. **脱离 Obot 独立运行**：MCP 服务直接校验企业 IdP（OIDC）令牌，网关改为可选；本机不再卡在 Obot 的 Docker 后端
4. **身份透传接口原型**：签名短时效令牌 → 旧系统设置当前用户 → 原有权限判断照常执行；P04 / P06 扩展到覆盖这条链路
5. 把本目录的测试整理成**权限回归报告**生成器（V1.2 新增的 P0 交付物）
6. P08（30–100 个工具的能力发现准确率）降为 P1

IT 编码场景不在本版范围内。
