import { describe, expect, it } from "vitest";

import { GroupPolicy, StaticPolicySource, codePolicySet } from "@portico/runtime";
import type { PolicySet } from "@portico/runtime";

import {
  PolicyDirectory,
  CachedDirectory,
  DirectoryError,
  StaticDirectory,
  parseStaticDirectory,
  type DirectoryEntry,
  type IdentityDirectory,
} from "../src/index.ts";

const TABLE = {
  "wecom:zhangsan": { sub: "E10023", name: "张三", groups: ["portico-sales-south"] },
  "dingtalk:0123abcd": { sub: "E10023", groups: ["portico-sales-south"] },
  "wecom:lisi": { sub: "E10024" },
};

describe("StaticDirectory", () => {
  it("按 平台:账号 查到工号；同一员工在两个平台可以映射到同一个工号", async () => {
    const directory = new StaticDirectory(TABLE);
    expect(await directory.lookup("wecom", "zhangsan")).toEqual({
      subjectId: "E10023",
      displayName: "张三",
      groups: ["portico-sales-south"],
    });
    expect((await directory.lookup("dingtalk", "0123abcd"))?.subjectId).toBe("E10023");
    expect(await directory.lookup("wecom", "lisi")).toEqual({ subjectId: "E10024", groups: [] });
  });

  it("查不到返回 null，不拿 userid 顶替工号", async () => {
    const directory = new StaticDirectory(TABLE);
    expect(await directory.lookup("wecom", "wangwu")).toBeNull();
    // 平台不同也查不到
    expect(await directory.lookup("dingtalk", "zhangsan")).toBeNull();
  });

  it("__proto__ / constructor 不会命中原型链", async () => {
    const directory = new StaticDirectory(TABLE);
    expect(await directory.lookup("wecom", "constructor")).toBeNull();
    expect(await directory.lookup("wecom", "__proto__")).toBeNull();
  });

  it("键不合规：拒绝加载", () => {
    for (const key of ["zhangsan", "feishu:zhangsan", "wecom:", "wecom:zhang san", "WECOM:zhangsan"]) {
      expect(() => new StaticDirectory({ [key]: { sub: "E1" } })).toThrow(DirectoryError);
    }
  });

  it("条目不合规：sub、name、groups、未知字段都拒绝", () => {
    const bad = [
      { sub: "E 1" },
      { sub: "" },
      { sub: "E1", name: "" },
      { sub: "E1", groups: "portico-sales-south" },
      { sub: "E1", groups: ["a\u200b"] },
      { sub: "E1", group: ["a"] },
      "E1",
    ];
    for (const entry of bad) {
      expect(() => new StaticDirectory({ "wecom:x": entry })).toThrow(DirectoryError);
    }
  });

  it("parseStaticDirectory：缺省、非 JSON、非对象都拒绝，且不回显原文", () => {
    expect(() => parseStaticDirectory(undefined)).toThrow(/PORTICO_BOT_DIRECTORY/);
    let message = "";
    try {
      parseStaticDirectory('{"wecom:zhangsan": oops}');
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain("不是合法的 JSON");
    expect(message).not.toContain("zhangsan");
    expect(() => parseStaticDirectory("[]")).toThrow(DirectoryError);
    expect(parseStaticDirectory(JSON.stringify(TABLE)).size).toBe(3);
  });
});

class CountingDirectory implements IdentityDirectory {
  calls = 0;
  fail = false;
  entry: DirectoryEntry | null = { subjectId: "E10023", groups: [] };

  lookup(): Promise<DirectoryEntry | null> {
    this.calls += 1;
    if (this.fail) {
      return Promise.reject(new Error("通讯录接口不可用"));
    }
    return Promise.resolve(this.entry);
  }
}

describe("CachedDirectory", () => {
  it("查到的结果缓存 10 分钟，过期后重新查", async () => {
    let now = 0;
    const inner = new CountingDirectory();
    const cached = new CachedDirectory(inner, { now: () => now });
    await cached.lookup("wecom", "zhangsan");
    now = 9 * 60_000;
    await cached.lookup("wecom", "zhangsan");
    expect(inner.calls).toBe(1);
    now = 10 * 60_000 + 1;
    await cached.lookup("wecom", "zhangsan");
    expect(inner.calls).toBe(2);
  });

  it("查不到的结果只缓存 1 分钟", async () => {
    let now = 0;
    const inner = new CountingDirectory();
    inner.entry = null;
    const cached = new CachedDirectory(inner, { now: () => now });
    expect(await cached.lookup("wecom", "wangwu")).toBeNull();
    now = 30_000;
    await cached.lookup("wecom", "wangwu");
    expect(inner.calls).toBe(1);
    now = 60_001;
    await cached.lookup("wecom", "wangwu");
    expect(inner.calls).toBe(2);
  });

  it("底层出错：直接抛，不缓存成'查不到'", async () => {
    const inner = new CountingDirectory();
    inner.fail = true;
    const cached = new CachedDirectory(inner);
    await expect(cached.lookup("wecom", "zhangsan")).rejects.toThrow(/不可用/);
    inner.fail = false;
    expect((await cached.lookup("wecom", "zhangsan"))?.subjectId).toBe("E10023");
    expect(inner.calls).toBe(2);
  });

  it("满了就淘汰，不会无限增长", async () => {
    const inner = new CountingDirectory();
    const cached = new CachedDirectory(inner, { maxEntries: 2 });
    await cached.lookup("wecom", "a");
    await cached.lookup("wecom", "b");
    await cached.lookup("wecom", "c");
    // a 被淘汰，再查会回源
    await cached.lookup("wecom", "a");
    expect(inner.calls).toBe(4);
  });
});

describe("PolicyDirectory（db 模式）", () => {
  const set = (overrides: Partial<PolicySet> = {}): PolicySet => ({
    revision: 3,
    authoritative: true,
    groups: new Map([["portico-sales-south", new GroupPolicy({ permissions: ["erp.order.read"] })]]),
    subjects: new Map([
      ["U-1001", { displayName: "张三", status: "active" as const }],
      ["U-1002", { displayName: "李四", status: "disabled" as const }],
    ]),
    accounts: new Map([
      ["wecom:zhangsan", "U-1001"],
      ["wecom:lisi", "U-1002"],
    ]),
    memberships: new Map([["U-1001", new Set(["portico-sales-south"])]]),
    disabledCapabilities: new Map(),
    ...overrides,
  });

  it("按平台账号查到工号、姓名与组", async () => {
    const directory = new PolicyDirectory(new StaticPolicySource(set()));
    expect(await directory.lookup("wecom", "zhangsan")).toEqual({
      subjectId: "U-1001",
      displayName: "张三",
      groups: ["portico-sales-south"],
    });
  });

  it("停用的员工、没登记的账号、别的平台：查不到", async () => {
    const directory = new PolicyDirectory(new StaticPolicySource(set()));
    expect(await directory.lookup("wecom", "lisi")).toBeNull();
    expect(await directory.lookup("wecom", "wangwu")).toBeNull();
    expect(await directory.lookup("dingtalk", "zhangsan")).toBeNull();
  });

  it("来源更新后立即生效；code 模式的来源一律查不到", async () => {
    const source = new StaticPolicySource(set());
    const directory = new PolicyDirectory(source);
    source.replace(set({ accounts: new Map() }));
    expect(await directory.lookup("wecom", "zhangsan")).toBeNull();
    source.replace(codePolicySet({}));
    expect(await directory.lookup("wecom", "zhangsan")).toBeNull();
  });
});
