/**
 * Obot 归属头 → Actor 的翻译层测试。
 *
 * 这一层是整个适配器的信任入口。它一旦出错，后面所有鉴权都是装饰品：
 * 如果伪造一个 Header 就能变成任意用户，两层鉴权全白做。
 *
 * 对应 poc-python-final:poc/tests/test_mcp_attribution.py（12 项）。
 */
import { describe, expect, it } from "vitest";

import { makeRegistry } from "./fixtures.ts";

import {
  CallerAttribution,
  GroupPolicy,
  HDR_GATEWAY_SECRET,
  HDR_IDP_GROUPS,
  HDR_USER_ID,
  HDR_USER_NAME,
  IdentityBridge,
  parseCsvLine,
  parseGroups,
} from "../src/integrations/obot.ts";
import { Unauthorized } from "../src/index.ts";

const SECRET = "gateway-shared-secret";

function headers(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    [HDR_GATEWAY_SECRET]: SECRET,
    [HDR_USER_ID]: "U-1001",
    [HDR_USER_NAME]: "华南销售",
    "x-obot-idp-groups": "portico-sales-south,portico-readonly",
    ...overrides,
  };
}

/** 去掉某个头（不能用 delete 动态键，lint 会拦）。 */
function without(
  source: Record<string, string>,
  name: string,
): Record<string, string> {
  return Object.fromEntries(Object.entries(source).filter(([key]) => key !== name));
}

function makeBridge(): IdentityBridge {
  return new IdentityBridge(
    {
      "portico-sales-south": new GroupPolicy({
        permissions: ["erp.order.read", "crm.customer.write"],
        scope: { region: ["south-china"], customer_owner: ["*"] },
      }),
      "portico-readonly": new GroupPolicy({
        permissions: ["erp.order.read"],
        scope: { customer_owner: ["*"] },
      }),
    },
    { orgId: "org-test" },
  );
}

describe("test_mcp_attribution.py", () => {
  // ---------- 来源证明 ----------

  it("test_missing_gateway_secret_is_rejected", () => {
    // 没有网关证明头 = 不是从 Obot 来的，直接拒。
    const h = without(headers(), HDR_GATEWAY_SECRET);

    expect(() => CallerAttribution.fromHeaders(h, { gatewaySecret: SECRET })).toThrow(
      Unauthorized,
    );
    expect(() => CallerAttribution.fromHeaders(h, { gatewaySecret: SECRET })).toThrow(
      /网关证明头/,
    );
  });

  it("test_wrong_gateway_secret_is_rejected", () => {
    // 知道有这道门，但密码不对。
    expect(() =>
      CallerAttribution.fromHeaders(headers({ [HDR_GATEWAY_SECRET]: "wrong" }), {
        gatewaySecret: SECRET,
      }),
    ).toThrow(Unauthorized);
  });

  it("test_missing_user_id_is_rejected", () => {
    // 有网关证明但没身份头，说明 Obot 那边没勾 injectObotHeaders——配置错误也要拒。
    const h = without(headers(), HDR_USER_ID);

    expect(() => CallerAttribution.fromHeaders(h, { gatewaySecret: SECRET })).toThrow(
      Unauthorized,
    );
    expect(() => CallerAttribution.fromHeaders(h, { gatewaySecret: SECRET })).toThrow(
      /injectObotHeaders/,
    );
  });

  it("test_header_lookup_is_case_insensitive", () => {
    // HTTP 头大小写不敏感，实现必须容忍。
    const attribution = CallerAttribution.fromHeaders(
      {
        [HDR_GATEWAY_SECRET]: SECRET,
        "X-Obot-User-Id": "U-7777",
        "X-Obot-IDP-Groups": "portico-sales-south",
      },
      { gatewaySecret: SECRET },
    );

    expect(attribution.obotUserId).toBe("U-7777");
    expect(attribution.groups).toEqual(new Set(["portico-sales-south"]));
  });

  // ---------- 组解析 ----------

  it("test_groups_parsed_from_csv", () => {
    // Obot 用 CSV（已排序去重）编码组声明。
    const attribution = CallerAttribution.fromHeaders(headers({ [HDR_IDP_GROUPS]: "a,b,c" }), {
      gatewaySecret: SECRET,
    });

    expect(attribution.groups).toEqual(new Set(["a", "b", "c"]));
  });

  it("test_empty_and_blank_groups", () => {
    for (const raw of ["", "   ", ","]) {
      const attribution = CallerAttribution.fromHeaders(headers({ [HDR_IDP_GROUPS]: raw }), {
        gatewaySecret: SECRET,
      });
      expect(attribution.groups, JSON.stringify(raw)).toEqual(new Set());
    }
  });

  // ---------- 组 → 权限与范围 ----------

  it("test_permissions_union_across_groups", () => {
    const attribution = CallerAttribution.fromHeaders(
      headers({ [HDR_IDP_GROUPS]: "portico-sales-south,portico-readonly" }),
      { gatewaySecret: SECRET },
    );

    const actor = makeBridge().resolve(attribution);

    expect(actor.permissions).toEqual(new Set(["erp.order.read", "crm.customer.write"]));
    expect(actor.scopeOf("region")).toEqual(new Set(["south-china"]));
  });

  it("test_unknown_group_grants_nothing", () => {
    // 未知组静默忽略——不能因为不认识就给了默认权限。
    const attribution = CallerAttribution.fromHeaders(
      headers({ [HDR_IDP_GROUPS]: "totally-unknown-group" }),
      { gatewaySecret: SECRET },
    );

    const actor = makeBridge().resolve(attribution);

    expect(actor.permissions).toEqual(new Set());
    expect(actor.scopeOf("region")).toEqual(new Set());
  });

  it("test_no_groups_means_no_access", () => {
    const attribution = CallerAttribution.fromHeaders(headers({ [HDR_IDP_GROUPS]: "" }), {
      gatewaySecret: SECRET,
    });

    const actor = makeBridge().resolve(attribution);

    expect(actor.permissions.size).toBe(0);
    expect(Object.keys(actor.scope)).toEqual([]);
  });

  it("test_customer_owner_always_self_not_group", () => {
    // 客户归属维度永远是调用人自己，即便组里写了 '*'。
    const attribution = CallerAttribution.fromHeaders(
      headers({ [HDR_USER_ID]: "U-1001", [HDR_IDP_GROUPS]: "portico-sales-south" }),
      { gatewaySecret: SECRET },
    );

    const actor = makeBridge().resolve(attribution);

    expect(actor.scopeOf("customer_owner")).toEqual(new Set(["U-1001"]));
  });

  it("test_customer_owner_not_invented_when_no_group_grants_it", () => {
    // 没有任何组授予 customer_owner 维度时，不能凭空补一个范围出来。
    const bridge = new IdentityBridge(
      {
        "portico-report": new GroupPolicy({
          permissions: ["erp.order.read"],
          scope: { region: ["south-china"] },
        }),
      },
      { orgId: "org-test" },
    );
    const attribution = CallerAttribution.fromHeaders(
      headers({ [HDR_IDP_GROUPS]: "portico-report" }),
      { gatewaySecret: SECRET },
    );

    const actor = bridge.resolve(attribution);

    expect(actor.scopeOf("customer_owner")).toEqual(new Set());
    expect(Object.hasOwn(actor.scope, "customer_owner")).toBe(false);
  });

  it("test_two_users_same_group_get_their_own_customers", () => {
    // 同一组的两个人，客户维度各自收敛到自己，互不可见。
    const bridge = makeBridge();
    const resolveFor = (userId: string) =>
      bridge.resolve(
        CallerAttribution.fromHeaders(
          headers({ [HDR_USER_ID]: userId, [HDR_IDP_GROUPS]: "portico-sales-south" }),
          { gatewaySecret: SECRET },
        ),
      );

    const a = resolveFor("U-1001");
    const b = resolveFor("U-1002");

    expect(a.scopeOf("customer_owner")).toEqual(new Set(["U-1001"]));
    expect(b.scopeOf("customer_owner")).toEqual(new Set(["U-1002"]));
    expect([...a.scopeOf("customer_owner")].some((v) => b.scopeOf("customer_owner").has(v))).toBe(
      false,
    );
  });
});

describe("CSV 解析与 Python csv.reader 默认方言逐例一致", () => {
  // 黄金向量由本机 Python 生成：
  //   python -c 'import csv; print(list(csv.reader(["<case>"])))'
  // 注意默认方言不是 RFC 4180：引号只在字段开头有特殊含义，`"x" y` 的空白保留。
  const cases: [string, string[]][] = [
    ['"unterminated,b', ["unterminated,b"]],
    ['a"b,c', ['a"b', "c"]],
    ['"x" y,z', ["x y", "z"]],
    ['a""b', ['a""b']],
    ['"a""b",c', ['a"b', "c"]],
    ["a,,b", ["a", "", "b"]],
    // 下面这些是补充的边界，同样用 Python 实测过
    ['"x"y,z', ["xy", "z"]],
    ['"x" ,z', ["x ", "z"]],
    ["a,b,", ["a", "b", ""]],
    ['"a"b"c,d', ['ab"c', "d"]],
    ['" spaced ",x', [" spaced ", "x"]],
  ];

  it.each(cases)("%j → %j", (raw, expected) => {
    expect(parseCsvLine(raw)).toEqual(expected);
  });
});

describe("组声明的归一化", () => {
  it("去掉每个组名两侧的空白，丢掉空项", () => {
    expect(parseGroups(" a , ,b ")).toEqual(new Set(["a", "b"]));
  });

  it("Python str.strip 的字符集：\\x1c-\\x1f 与 \\xa0 也会被剥掉", () => {
    // JS 的 trim() 不剥 \x1c-\x1f，也不剥 \xa0
    expect(" \x1c\xa0a\x1f ".trim()).not.toBe("a");
    expect(parseGroups("\x1ca\x1f,\xa0b\xa0")).toEqual(new Set(["a", "b"]));
  });

  it("组名里的 __proto__ / constructor 不会命中原型链", () => {
    // 用普通对象存策略时，policies["__proto__"] 取到的是 Object.prototype，
    // policies["constructor"] 取到的是 Object 构造函数——都会凭空"匹配"上一个不存在的策略。
    const bridge = new IdentityBridge(
      {
        "portico-sales-south": new GroupPolicy({ permissions: ["erp.order.read"] }),
      },
      { orgId: "org-test" },
    );
    const attribution = CallerAttribution.fromHeaders(
      headers({ [HDR_IDP_GROUPS]: "__proto__,constructor,toString" }),
      { gatewaySecret: SECRET },
    );

    const actor = bridge.resolve(attribution);

    expect(actor.permissions.size).toBe(0);
  });

  it("确实登记为 __proto__ 的组才会生效（Map 而不是原型查找）", () => {
    const bridge = new IdentityBridge({}, { orgId: "org-test" });
    bridge.setGroupPolicy("__proto__", new GroupPolicy({ permissions: ["erp.order.read"] }));

    const actor = bridge.resolve(
      CallerAttribution.fromHeaders(headers({ [HDR_IDP_GROUPS]: "__proto__" }), {
        gatewaySecret: SECRET,
      }),
    );

    expect(actor.permissions).toEqual(new Set(["erp.order.read"]));
  });
});

describe("归属层与策略层的衔接", () => {
  it("归属解析失败时抛 Unauthorized，不会降级成匿名主体", () => {
    for (const broken of [
      headers({ [HDR_GATEWAY_SECRET]: "" }),
      headers({ [HDR_USER_ID]: "" }),
    ]) {
      expect(() => CallerAttribution.fromHeaders(broken, { gatewaySecret: SECRET })).toThrow(
        Unauthorized,
      );
    }
  });

  it("空权限的主体连能力都发现不了（fail-closed 在注册中心生效）", () => {
    // 归属层不负责拒绝，拒绝发生在"发现即鉴权"。这里断言的是那条链路的下游结果：
    // 未知组 → 空权限 → registry.canDiscover 为假。原来这条只写了
    // `expect(new Forbidden("x")).toBeInstanceOf(Forbidden)`，是同义反复。
    const registry = makeRegistry();
    const actor = makeBridge().resolve(
      CallerAttribution.fromHeaders(headers({ [HDR_IDP_GROUPS]: "unknown" }), {
        gatewaySecret: SECRET,
      }),
    );

    expect(actor.permissions.size).toBe(0);
    expect(registry.discover(actor)).toEqual([]);
    const contract = registry.latest("erp.order.search");
    expect(contract).not.toBeNull();
    expect(registry.canDiscover(actor, contract as never)).toBe(false);
  });
});

describe("D-29 引号外的 CR/LF 一律拒绝", () => {
  // Python 的 csv.reader 在引号外的字段里遇到 CR/LF 会抛 csv.Error（不是 PorticoError，
  // 在 Python 版里就是 500）。TS 显式抛 Unauthorized：经 HTTP 不可达（头值不能含 CR/LF），
  // 但 parseGroups 是导出 API，fail-closed 更合适。
  //
  // 比 Python 更严的一处：Python 接受"行尾"的 CR/LF（当作记录终止符，如 "a,b\r" → ['a','b']），
  // 这里连行尾也拒绝。经 HTTP 同样不可达，方向是 fail-closed。

  it("未加引号的字段里出现 CR 时抛 Unauthorized", () => {
    expect(() => parseCsvLine("a\rb")).toThrow(Unauthorized);
  });

  it("未加引号的字段里出现 LF 时抛 Unauthorized", () => {
    expect(() => parseCsvLine("a\nb")).toThrow(Unauthorized);
  });

  it("引号闭合之后的未加引号片段里出现 CR 时抛 Unauthorized", () => {
    // `"a"b\rc`：引号内的 a 没问题，闭合后的 b\rc 是未加引号字段
    expect(() => parseCsvLine('"a"b\rc')).toThrow(Unauthorized);
  });

  it("行尾的 CR/LF 也拒绝（比 Python 严，fail-closed）", () => {
    expect(() => parseCsvLine("a,b\r")).toThrow(Unauthorized);
    expect(() => parseCsvLine("a,b\n")).toThrow(Unauthorized);
  });

  it("引号内的 CR/LF 照常接受（Python 同样接受，多行记录）", () => {
    expect(parseCsvLine('"a\rb"')).toEqual(["a\rb"]);
    expect(parseCsvLine('"a\nb",c')).toEqual(["a\nb", "c"]);
  });

  it("parseGroups 也拒绝：组声明里出现引号外 CR/LF", () => {
    expect(() => parseGroups("a\rb")).toThrow(Unauthorized);
    expect(() => parseGroups("portico-sales-south\nportico-readonly")).toThrow(Unauthorized);
    // 引号里的换行仍然可以
    expect(parseGroups('"a\nb",c')).toEqual(new Set(["a\nb", "c"]));
  });

  it("正常输入不受影响", () => {
    expect(parseGroups("a,b,c")).toEqual(new Set(["a", "b", "c"]));
    expect(parseGroups("")).toEqual(new Set());
  });
});

describe("D-31 受关注头的长度上限", () => {
  const TOO_LONG = "x".repeat(2049);

  it("超过 2048 字符的头被拒，并指出是哪个头", () => {
    const error = (() => {
      try {
        CallerAttribution.fromHeaders(headers({ [HDR_USER_NAME]: TOO_LONG }), {
          gatewaySecret: SECRET,
        });
        return null;
      } catch (caught) {
        return caught;
      }
    })();

    expect(error).toBeInstanceOf(Unauthorized);
    expect((error as Unauthorized).details["header"]).toBe(HDR_USER_NAME);
  });

  it("恰好 2048 字符可以接受（上限是闭区间）", () => {
    const attribution = CallerAttribution.fromHeaders(
      headers({ [HDR_USER_NAME]: "x".repeat(2048) }),
      { gatewaySecret: SECRET },
    );

    expect(attribution.userName.length).toBe(2048);
  });

  it("长度检查发生在密钥比对之前", () => {
    // 给一个错误密钥 + 一个超长头：必须先报"过长"。
    // 反过来的话，攻击者可以用超长头做密钥探测的侧信道。
    const error = (() => {
      try {
        CallerAttribution.fromHeaders(
          headers({ [HDR_GATEWAY_SECRET]: "wrong-secret", [HDR_IDP_GROUPS]: TOO_LONG }),
          { gatewaySecret: SECRET },
        );
        return null;
      } catch (caught) {
        return caught;
      }
    })();

    expect(error).toBeInstanceOf(Unauthorized);
    expect((error as Unauthorized).details["header"]).toBe(HDR_IDP_GROUPS);
    expect((error as Error).message).toContain("过长");
    expect((error as Error).message).not.toContain("不匹配");
  });

  it("缺少密钥时，超长头也先被报出来", () => {
    const error = (() => {
      try {
        CallerAttribution.fromHeaders({ [HDR_USER_ID]: TOO_LONG }, { gatewaySecret: SECRET });
        return null;
      } catch (caught) {
        return caught;
      }
    })();

    expect(error).toBeInstanceOf(Unauthorized);
    expect((error as Unauthorized).details["header"]).toBe(HDR_USER_ID);
  });
});
