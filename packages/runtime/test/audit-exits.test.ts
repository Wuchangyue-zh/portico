/**
 * §17 M-2：静态枚举 gateway.ts 的审计出口，与场景表逐一对照。
 *
 * 上一轮的守卫测试只覆盖了 14 个**场景**，而 gateway.ts 里写审计的出口有 20 多个，
 * 至少 9 个没被遍历到，另有 1 个出口完全不写审计。这一轮改成**静态枚举**：
 *
 *   1. 扫描 gateway.ts 源码，数出所有 `// EXIT:n` 标记（每个审计出口一个）；
 *   2. 与下面 scenario 表逐一对照：出口没有场景、场景引用了不存在的出口、
 *      编号重复或跳号，测试都失败；
 *   3. 每个场景真的跑一遍，断言它产出的审计里**至少有一条**满足该场景的
 *      predicate——predicate 写的就是"这个出口特有的那条审计"。
 *
 * 所以"新增一个出口但忘了加场景"会让这条测试失败，而不是悄悄漏掉。
 *
 * 出口里不包括"审计写失败"本身：那是出口写不进去的路径，不是出口；相关行为
 * 在 gateway-persistence.test.ts 的 §8-6 / C-3 / M-4 里覆盖。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { CapabilityContract, loadContract } from "@portico/contract";

import {
  AdapterRegistry,
  CapabilityRegistry,
  ClaimRaceError,
  ExecutionContext,
  Forbidden,
  LocalGateway,
  MemoryAuditSink,
  MemoryIdempotencyStore,
  canonicalDigest,
  isAuditReasonCode,
  type AuditEvent,
  type ClaimInput,
  type ClaimResult,
  type IdempotencyRecord,
  type IdempotencyScope,
  type IdempotencyState,
  type IdempotencyStore,
  type AccessGuard,
} from "../src/index.ts";
import { EXAMPLES, NOV_RANGE, actorFor, makeIdp } from "./fixtures.ts";

const ERP_ID = "erp.order.search";
const CRM_ID = "crm.customer.update_note";
const NOTE = { customer_id: "C-1001", note: "跟进", expected_version: 3 };

/** 扫描 gateway.ts 里 `// EXIT:n` 标记，返回 n 的升序列表。 */
function enumerateGatewayExits(): number[] {
  const source = readFileSync(join(import.meta.dirname, "..", "src", "gateway.ts"), "utf8");
  const found: number[] = [];
  for (const match of source.matchAll(/\/\/ EXIT:(\d+)/g)) {
    found.push(Number(match[1]));
  }
  return found.sort((left, right) => left - right);
}

// ---- 适配器桩 ----

type CrmBehavior = "ok" | "throw" | "business" | "hang";
type ErpBehavior = "ok" | "throw";

class CrmAdapter {
  readonly ref = "adapter://crm/rest-v1";
  readonly behavior: CrmBehavior;
  calls = 0;

  constructor(behavior: CrmBehavior = "ok") {
    this.behavior = behavior;
  }

  execute(ctx: ExecutionContext): Promise<Record<string, unknown>> {
    this.calls += 1;
    switch (this.behavior) {
      case "throw":
        return Promise.reject(new TypeError("上游驱动炸了"));
      case "business":
        return Promise.reject(new Forbidden("客户不存在或不在你的负责范围内"));
      case "hang":
        // 真的挂起，直到网关 abort（M-9①：超时场景必须真超时）
        return new Promise<Record<string, unknown>>((_resolve, reject) => {
          ctx.signal.addEventListener(
            "abort",
            () => {
              reject(new Error("被中止"));
            },
            { once: true },
          );
        });
      default:
        return Promise.resolve({ new_version: 4 });
    }
  }
}

class ErpAdapter {
  readonly ref = "adapter://erp/rest-v2";
  readonly behavior: ErpBehavior;
  calls = 0;

  constructor(behavior: ErpBehavior = "ok") {
    this.behavior = behavior;
  }

  execute(): Promise<Record<string, unknown>> {
    this.calls += 1;
    if (this.behavior === "throw") {
      return Promise.reject(new TypeError("ERP 连接被重置"));
    }
    return Promise.resolve({ rows: [], total: 0 });
  }
}

/** 可以只替换部分方法的存储；没替换的走真实的内存实现。 */
class StubStore implements IdempotencyStore {
  readonly #inner: IdempotencyStore = new MemoryIdempotencyStore();
  readonly #overrides: Partial<IdempotencyStore>;

  constructor(overrides: Partial<IdempotencyStore> = {}) {
    this.#overrides = overrides;
  }

  claim(input: ClaimInput): Promise<ClaimResult> {
    return this.#overrides.claim === undefined
      ? this.#inner.claim(input)
      : this.#overrides.claim(input);
  }

  complete(scope: IdempotencyScope, response: unknown, traceId: string): Promise<boolean> {
    return this.#overrides.complete === undefined
      ? this.#inner.complete(scope, response, traceId)
      : this.#overrides.complete(scope, response, traceId);
  }

  release(scope: IdempotencyScope, traceId: string): Promise<boolean> {
    return this.#overrides.release === undefined
      ? this.#inner.release(scope, traceId)
      : this.#overrides.release(scope, traceId);
  }

  markUncertain(scope: IdempotencyScope, traceId: string): Promise<boolean> {
    return this.#overrides.markUncertain === undefined
      ? this.#inner.markUncertain(scope, traceId)
      : this.#overrides.markUncertain(scope, traceId);
  }

  get(scope: IdempotencyScope): Promise<IdempotencyRecord | null> {
    return this.#overrides.get === undefined ? this.#inner.get(scope) : this.#overrides.get(scope);
  }
}

/** 构造一条"库里已经有"的记录；digest 默认与 NOTE 匹配。 */
function existingRecord(
  state: IdempotencyState,
  overrides: Partial<IdempotencyRecord> = {},
): IdempotencyRecord {
  const now = new Date();
  return {
    scope: { orgId: "org-demo", actorId: "U-1001", capabilityId: CRM_ID, idempotencyKey: "stub" },
    requestDigest: canonicalDigest(NOTE),
    state,
    response: null,
    traceId: "trc_stub",
    createdAt: now,
    lockedUntil: now,
    expiresAt: new Date(now.getTime() + 86_400_000),
    ...overrides,
  };
}

/** claim 永远返回"已有记录"。 */
function existingStore(
  record: IdempotencyRecord,
  overrides: Partial<IdempotencyStore> = {},
): StubStore {
  return new StubStore({ claim: () => Promise.resolve({ kind: "existing", record }), ...overrides });
}

// ---- 世界 ----

interface WorldOptions {
  readonly crm?: CrmBehavior;
  readonly erp?: ErpBehavior;
  readonly crmTimeoutMs?: number;
  /** 覆盖 crm 契约（出口 7 需要去掉 input_schema 里的 maximum）。 */
  readonly crmRaw?: Record<string, unknown>;
  /** false 表示不注册 ERP 适配器（制造"适配器缺失"）。 */
  readonly registerErpAdapter?: boolean;
  readonly store?: IdempotencyStore;
  /** 停用名单（出口 26）。 */
  readonly guard?: AccessGuard;
}

interface World {
  readonly gateway: LocalGateway;
  readonly audit: MemoryAuditSink;
  readonly crm: CrmAdapter;
  readonly erp: ErpAdapter;
}

function makeWorld(options: WorldOptions = {}): World {
  const crm = new CrmAdapter(options.crm ?? "ok");
  const erp = new ErpAdapter(options.erp ?? "ok");
  const adapters = new AdapterRegistry();
  adapters.register(crm);
  if (options.registerErpAdapter !== false) {
    adapters.register(erp);
  }

  const registry = new CapabilityRegistry();
  registry.registerAll([loadContract(join(EXAMPLES, "erp.order.search.json"))], { publish: true });
  const crmRaw =
    options.crmRaw ?? loadContract(join(EXAMPLES, "crm.customer.update_note.json")).raw;
  registry.register(
    new CapabilityContract({
      ...crmRaw,
      status: "published",
      ...(options.crmTimeoutMs === undefined ? {} : { timeout_ms: options.crmTimeoutMs }),
    }),
  );

  const audit = new MemoryAuditSink();
  const store = options.store ?? new MemoryIdempotencyStore();
  return {
    gateway: new LocalGateway(registry, adapters, audit, store, options.guard === undefined ? {} : { accessGuard: options.guard }),
    audit,
    crm,
    erp,
  };
}

/** 跑一个场景：这次调用新写入的审计事件，加上它抛出的错误。 */
interface Outcome {
  readonly events: AuditEvent[];
  readonly error: unknown;
}

async function outcomeOf(world: World, run: () => Promise<unknown>): Promise<Outcome> {
  const before = world.audit.events.length;
  let error: unknown = null;
  try {
    await run();
  } catch (caught) {
    error = caught;
  }
  return { events: world.audit.events.slice(before), error };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 去掉 crm 契约里 expected_version 的 maximum，让大整数能走到 canonicalDigest。 */
function crmRawWithoutVersionMaximum(): Record<string, unknown> {
  const raw = structuredClone(
    loadContract(join(EXAMPLES, "crm.customer.update_note.json")).raw,
  ) as Record<string, unknown>;
  const schema = raw["input_schema"] as Record<string, unknown>;
  const properties = schema["properties"] as Record<string, Record<string, unknown>>;
  delete properties["expected_version"]?.["maximum"];
  return raw;
}

// ---- 场景表 ----

interface Scenario {
  /** gateway.ts 里 `// EXIT:n` 的编号。 */
  readonly exits: readonly number[];
  readonly name: string;
  readonly run: () => Promise<Outcome>;
  /** 这个出口特有的那条审计。 */
  readonly expect: (event: AuditEvent) => boolean;
  /**
   * 这个出口特有的那条错误文案（子串）。不给表示"这次应当成功返回"。
   *
   * 光看审计分不出口：出口 1/2/3 都是 VALIDATION_ERROR + deny，
   * 13/14 都是 UPSTREAM_UNAVAILABLE + deny，15/19/20/22 都是 UPSTREAM_UNAVAILABLE + failed。
   * 加上"抛的是哪个错误"才真正区分得开。
   */
  readonly errorContains?: string | null;
}

function scenarios(): Scenario[] {
  const south = (): ReturnType<typeof actorFor> => actorFor(makeIdp(), "U-1001");
  const intern = (): ReturnType<typeof actorFor> => actorFor(makeIdp(), "U-1003");

  return [
    {
      exits: [1],
      name: "入参校验失败",
      errorContains: "入参不合法：page_size",
      expect: (event) => event.reasonCode === "VALIDATION_ERROR" && event.phase === "outcome",
      run: async () => {
        const world = makeWorld();
        return outcomeOf(world, () =>
          world.gateway.invoke(south(), ERP_ID, { ...NOV_RANGE, page_size: "x" }),
        );
      },
    },
    {
      exits: [2],
      name: "写操作缺幂等键",
      errorContains: "必须携带幂等键",
      expect: (event) => event.reasonCode === "VALIDATION_ERROR" && event.decision === "deny",
      run: async () => {
        const world = makeWorld();
        return outcomeOf(world, () => world.gateway.invoke(south(), CRM_ID, NOTE));
      },
    },
    {
      exits: [3],
      name: "幂等键格式非法",
      errorContains: "幂等键不合法",
      expect: (event) => event.reasonCode === "VALIDATION_ERROR" && event.decision === "deny",
      run: async () => {
        const world = makeWorld();
        return outcomeOf(world, () =>
          world.gateway.invoke(south(), CRM_ID, NOTE, { idempotencyKey: "has space" }),
        );
      },
    },
    {
      exits: [4],
      name: "适配器缺失",
      errorContains: "未找到适配器",
      expect: (event) =>
        event.reasonCode === "UPSTREAM_UNAVAILABLE" && event.resultStatus === "failed",
      run: async () => {
        const world = makeWorld({ registerErpAdapter: false });
        return outcomeOf(world, () => world.gateway.invoke(south(), ERP_ID, NOV_RANGE));
      },
    },
    {
      exits: [5],
      name: "只读执行失败",
      errorContains: "ERP 连接被重置",
      expect: (event) =>
        event.capabilityId === ERP_ID &&
        event.phase === "outcome" &&
        event.resultStatus === "failed",
      run: async () => {
        const world = makeWorld({ erp: "throw" });
        return outcomeOf(world, () => world.gateway.invoke(south(), ERP_ID, NOV_RANGE));
      },
    },
    {
      exits: [6],
      name: "只读成功",
      errorContains: null,
      expect: (event) =>
        event.capabilityId === ERP_ID && event.reasonCode === "OK" && event.phase === "outcome",
      run: async () => {
        const world = makeWorld();
        return outcomeOf(world, () => world.gateway.invoke(south(), ERP_ID, NOV_RANGE));
      },
    },
    {
      exits: [7],
      name: "digest 失败（超过 2^53-1 的整数）",
      errorContains: "超出可精确表示的范围",
      expect: (event) => event.reasonCode === "VALIDATION_ERROR" && event.decision === "deny",
      run: async () => {
        // 契约里的 maximum 会先被 schema 拦下（那是出口 1，见
        // gateway-persistence.test.ts 的 D-20）。要真正走到 canonicalDigest，
        // 必须去掉 maximum——这条测的正是"schema 放行、摘要拒绝"这一层。
        const world = makeWorld({ crmRaw: crmRawWithoutVersionMaximum() });
        return outcomeOf(world, () =>
          world.gateway.invoke(
            south(),
            CRM_ID,
            { ...NOTE, expected_version: 9_007_199_254_740_993 },
            { idempotencyKey: "e7" },
          ),
        );
      },
    },
    {
      exits: [8],
      name: "attempt 审计（执行前）",
      errorContains: null,
      expect: (event) => event.phase === "attempt" && event.resultStatus === "pending",
      run: async () => {
        const world = makeWorld();
        return outcomeOf(world, () =>
          world.gateway.invoke(south(), CRM_ID, NOTE, { idempotencyKey: "e8" }),
        );
      },
    },
    {
      exits: [9],
      name: "适配器业务拒绝（产生副作用之前）",
      errorContains: "客户不存在或不在你的负责范围内",
      expect: (event) =>
        event.phase === "outcome" &&
        event.resultStatus === "failed" &&
        event.reasonCode === "FORBIDDEN",
      run: async () => {
        const world = makeWorld({ crm: "business" });
        return outcomeOf(world, () =>
          world.gateway.invoke(south(), CRM_ID, NOTE, { idempotencyKey: "e9" }),
        );
      },
    },
    {
      exits: [10],
      name: "未知异常（结果不确定 → uncertain）",
      errorContains: "上游驱动炸了",
      expect: (event) => event.phase === "outcome" && event.resultStatus === "failed",
      run: async () => {
        const world = makeWorld({ crm: "throw" });
        return outcomeOf(world, () =>
          world.gateway.invoke(south(), CRM_ID, NOTE, { idempotencyKey: "e10" }),
        );
      },
    },
    {
      exits: [11],
      name: "收尾失败（complete 抛错）",
      errorContains: "结果未知",
      expect: (event) => event.reasonCode === "UPSTREAM_UNAVAILABLE" && event.resultStatus === "failed",
      run: async () => {
        const store = new StubStore({ complete: () => Promise.reject(new Error("写不进去")) });
        const world = makeWorld({ store });
        return outcomeOf(world, () =>
          world.gateway.invoke(south(), CRM_ID, NOTE, { idempotencyKey: "e11" }),
        );
      },
    },
    {
      exits: [12],
      name: "写入成功",
      errorContains: null,
      expect: (event) =>
        event.phase === "outcome" && event.reasonCode === "OK" && event.resultStatus === "succeeded",
      run: async () => {
        const world = makeWorld();
        return outcomeOf(world, () =>
          world.gateway.invoke(south(), CRM_ID, NOTE, { idempotencyKey: "e12" }),
        );
      },
    },
    {
      exits: [13],
      name: "claim 抛普通错误（不重试，直接失败）",
      errorContains: "幂等占位失败，已拒绝执行",
      expect: (event) => event.reasonCode === "UPSTREAM_UNAVAILABLE" && event.decision === "deny",
      run: async () => {
        const store = new StubStore({ claim: () => Promise.reject(new Error("connection lost")) });
        const world = makeWorld({ store });
        return outcomeOf(world, () =>
          world.gateway.invoke(south(), CRM_ID, NOTE, { idempotencyKey: "e13" }),
        );
      },
    },
    {
      exits: [14],
      name: "claim 竞态重试耗尽",
      errorContains: "重试 3 次后仍未成功",
      expect: (event) => event.reasonCode === "UPSTREAM_UNAVAILABLE" && event.decision === "deny",
      run: async () => {
        const store = new StubStore({ claim: () => Promise.reject(new ClaimRaceError()) });
        const world = makeWorld({ store });
        return outcomeOf(world, () =>
          world.gateway.invoke(south(), CRM_ID, NOTE, { idempotencyKey: "e14" }),
        );
      },
    },
    {
      exits: [15],
      name: "库里的状态当前代码不认识",
      errorContains: "无法识别的状态",
      expect: (event) => event.reasonCode === "UPSTREAM_UNAVAILABLE" && event.resultStatus === "failed",
      run: async () => {
        const world = makeWorld({ store: existingStore(existingRecord("unknown")) });
        return outcomeOf(world, () =>
          world.gateway.invoke(south(), CRM_ID, NOTE, { idempotencyKey: "e15" }),
        );
      },
    },
    {
      exits: [16],
      name: "同键不同参数",
      errorContains: "同一幂等键提交了不同参数",
      expect: (event) => event.reasonCode === "IDEMPOTENCY_CONFLICT" && event.decision === "deny",
      run: async () => {
        const world = makeWorld({
          store: existingStore(existingRecord("succeeded", { requestDigest: "别的摘要" })),
        });
        return outcomeOf(world, () =>
          world.gateway.invoke(south(), CRM_ID, NOTE, { idempotencyKey: "e16" }),
        );
      },
    },
    {
      exits: [17],
      name: "resolved_executed 重放",
      errorContains: "已被人工核对为「已执行」",
      expect: (event) => event.reasonCode === "IDEMPOTENT_REPLAY" && event.resultStatus === "succeeded",
      run: async () => {
        const world = makeWorld({ store: existingStore(existingRecord("resolved_executed")) });
        return outcomeOf(world, () =>
          world.gateway.invoke(south(), CRM_ID, NOTE, { idempotencyKey: "e17" }),
        );
      },
    },
    {
      exits: [18],
      name: "succeeded 重放",
      errorContains: null,
      expect: (event) => event.reasonCode === "IDEMPOTENT_REPLAY" && event.resultStatus === "succeeded",
      run: async () => {
        const world = makeWorld({
          store: existingStore(existingRecord("succeeded", { response: { new_version: 4 } })),
        });
        return outcomeOf(world, () =>
          world.gateway.invoke(south(), CRM_ID, NOTE, { idempotencyKey: "e18" }),
        );
      },
    },
    {
      exits: [19],
      name: "租约过期，markUncertain 抛错",
      errorContains: "连接断了",
      expect: (event) => event.reasonCode === "UPSTREAM_UNAVAILABLE" && event.resultStatus === "failed",
      run: async () => {
        const expired = existingRecord("in_progress", { lockedUntil: new Date(Date.now() - 3_600_000) });
        const world = makeWorld({
          store: existingStore(expired, {
            markUncertain: () => Promise.reject(new Error("连接断了")),
          }),
        });
        return outcomeOf(world, () =>
          world.gateway.invoke(south(), CRM_ID, NOTE, { idempotencyKey: "e19" }),
        );
      },
    },
    {
      exits: [20],
      name: "租约过期，markUncertain 未生效且重读抛错",
      errorContains: "读取失败",
      expect: (event) => event.reasonCode === "UPSTREAM_UNAVAILABLE" && event.resultStatus === "failed",
      run: async () => {
        const expired = existingRecord("in_progress", { lockedUntil: new Date(Date.now() - 3_600_000) });
        const world = makeWorld({
          store: existingStore(expired, {
            markUncertain: () => Promise.resolve(false),
            get: () => Promise.reject(new Error("读取失败")),
          }),
        });
        return outcomeOf(world, () =>
          world.gateway.invoke(south(), CRM_ID, NOTE, { idempotencyKey: "e20" }),
        );
      },
    },
    {
      exits: [21],
      name: "记录状态刚刚变化（重读为 null）",
      errorContains: "记录状态刚刚变化",
      expect: (event) => event.reasonCode === "IDEMPOTENCY_CONFLICT" && event.resultStatus === "rejected",
      run: async () => {
        const expired = existingRecord("in_progress", { lockedUntil: new Date(Date.now() - 3_600_000) });
        const world = makeWorld({
          store: existingStore(expired, {
            markUncertain: () => Promise.resolve(false),
            get: () => Promise.resolve(null),
          }),
        });
        return outcomeOf(world, () =>
          world.gateway.invoke(south(), CRM_ID, NOTE, { idempotencyKey: "e21" }),
        );
      },
    },
    {
      exits: [22],
      name: "上一次结果未知（uncertain）",
      errorContains: "上一次执行的结果未知",
      expect: (event) => event.reasonCode === "UPSTREAM_UNAVAILABLE" && event.resultStatus === "failed",
      run: async () => {
        const world = makeWorld({ store: existingStore(existingRecord("uncertain")) });
        return outcomeOf(world, () =>
          world.gateway.invoke(south(), CRM_ID, NOTE, { idempotencyKey: "e22" }),
        );
      },
    },
    {
      exits: [23],
      name: "正在执行（租约未到期）",
      errorContains: "正在执行中",
      expect: (event) => event.reasonCode === "IDEMPOTENCY_CONFLICT" && event.resultStatus === "rejected",
      run: async () => {
        const running = existingRecord("in_progress", {
          lockedUntil: new Date(Date.now() + 3_600_000),
        });
        const world = makeWorld({ store: existingStore(running) });
        return outcomeOf(world, () =>
          world.gateway.invoke(south(), CRM_ID, NOTE, { idempotencyKey: "e23" }),
        );
      },
    },
    {
      exits: [24],
      name: "能力不可见（resolve 层拒绝）",
      errorContains: "能力不存在或无权访问",
      expect: (event) => event.reasonCode === "CAPABILITY_UNAVAILABLE" && event.decision === "deny",
      run: async () => {
        const world = makeWorld();
        return outcomeOf(world, () =>
          world.gateway.invoke(intern(), CRM_ID, NOTE, { idempotencyKey: "e24" }),
        );
      },
    },
    {
      exits: [26],
      name: "停用名单：员工已停用",
      errorContains: "未开通或已被停用",
      expect: (event) => event.reasonCode === "SUBJECT_DISABLED" && event.decision === "deny",
      run: async () => {
        const guard: AccessGuard = {
          check: () => ({ reasonCode: "SUBJECT_DISABLED", message: "你的账号未开通或已被停用" }),
        };
        const world = makeWorld({ guard });
        return outcomeOf(world, () => world.gateway.invoke(south(), ERP_ID, NOV_RANGE));
      },
    },
    {
      exits: [26],
      name: "停用名单：能力已停用",
      errorContains: "已被管理员临时停用",
      expect: (event) => event.reasonCode === "CAPABILITY_DISABLED" && event.decision === "deny",
      run: async () => {
        const guard: AccessGuard = {
          check: (_actor, capabilityId) =>
            capabilityId === CRM_ID ? { reasonCode: "CAPABILITY_DISABLED", message: "该能力已被管理员临时停用" } : null,
        };
        const world = makeWorld({ guard });
        return outcomeOf(world, () => world.gateway.invoke(south(), CRM_ID, NOTE, { idempotencyKey: "e26" }));
      },
    },
    {
      exits: [25],
      name: "policy 拒绝",
      errorContains: "超出授权范围",
      expect: (event) => event.reasonCode === "FORBIDDEN" && event.decision === "deny",
      run: async () => {
        const world = makeWorld();
        return outcomeOf(world, () =>
          world.gateway.invoke(south(), ERP_ID, { ...NOV_RANGE, region: "north-china" }),
        );
      },
    },
  ];
}

describe("§17 M-2 静态枚举 gateway.ts 的审计出口", () => {
  it("源码里的出口编号连续、无重复，且每个都有场景", () => {
    const exits = enumerateGatewayExits();
    const table = scenarios();

    expect(exits.length).toBeGreaterThan(0);
    // 编号必须是 1..n 连续：漏标一个会让后面的编号撞车，这里直接发现
    expect(exits).toEqual(exits.map((_value, index) => index + 1));

    const missing = exits.filter((exit) => !table.some((s) => s.exits.includes(exit)));
    expect(missing, `这些出口没有对应场景：${missing.join(", ")}`).toEqual([]);

    const extra = table.flatMap((s) => s.exits).filter((exit) => !exits.includes(exit));
    expect(extra, `场景表引用了不存在的出口：${extra.join(", ")}`).toEqual([]);
  });

  it("每个场景真的跑出该出口特有的审计，且 reasonCode 都在清单里", async () => {
    const bad: string[] = [];

    for (const scenario of scenarios()) {
      const { events, error } = await scenario.run();
      expect(events.length, `${scenario.name}：没有产生任何审计`).toBeGreaterThan(0);
      expect(
        events.some((event) => scenario.expect(event)),
        `${scenario.name}（出口 ${scenario.exits.join(",")}）：没有出现该出口特有的审计，实际为 ${events
          .map((event) => `${event.phase}/${event.reasonCode ?? "-"}/${event.resultStatus}`)
          .join(" | ")}`,
      ).toBe(true);

      // 审计文案不足以区分出口，还要断言"抛的是哪个错误"
      if (scenario.errorContains === null) {
        expect(messageOf(error), `${scenario.name}：本应成功返回`).toBe("null");
      } else {
        expect(messageOf(error), `${scenario.name}：错误文案对不上`).toContain(
          scenario.errorContains,
        );
      }

      for (const event of events) {
        if (event.reasonCode === null || !isAuditReasonCode(event.reasonCode)) {
          bad.push(`${scenario.name}: ${String(event.reasonCode)}`);
        }
        expect(event.reason).toBe(event.reasonDetail ?? event.reasonCode);
      }
    }

    expect(bad).toEqual([]);
  }, 120_000);

  it("M-9①：'超时'场景是真的超时，不是立刻成功", async () => {
    const world = makeWorld({ crm: "hang", crmTimeoutMs: 100 });
    const startedAt = Date.now();
    const { events } = await outcomeOf(world, () =>
      world.gateway.invoke(actorFor(makeIdp(), "U-1001"), CRM_ID, NOTE, { idempotencyKey: "e-timeout" }),
    );
    const elapsed = Date.now() - startedAt;

    expect(elapsed).toBeGreaterThanOrEqual(100);
    // 真的超时 → reasonCode 是 UPSTREAM_UNAVAILABLE；如果适配器立刻成功，
    // 这里会是 OK，用例就会失败
    expect(events.map((event) => event.reasonCode)).toContain("UPSTREAM_UNAVAILABLE");
    // 适配器真的被调用过，不是"没执行就报超时"
    expect(world.crm.calls).toBe(1);
  }, 30_000);
});
