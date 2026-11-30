/**
 * Mock CRM 适配器 —— 模拟"源系统支持用户级权限"的较理想场景。
 *
 * 与 ERP 相反，这里 CRM 自己按客户归属校验写入权（契约里 data_scope.enforced_by =
 * source_system），适配器只做转发与幂等。顺带把写入最难的三件事跑通：幂等、乐观锁、越权拒绝。
 *
 * 对应 poc-python-final:poc/src/portico_poc/adapters/mock_crm.py。
 */
import { Forbidden, IdempotencyConflict, ValidationError, VersionConflict } from "@portico/runtime";
import type { ExecutionContext } from "@portico/runtime";

import { canonicalDigest } from "./canonical.ts";

interface Note {
  readonly note_id: string;
  readonly text: string;
  readonly author: string;
}

class Customer {
  readonly customerId: string;
  readonly name: string;
  readonly owner: string;
  version: number;
  readonly notes: Note[] = [];

  constructor(customerId: string, name: string, owner: string, version = 1) {
    this.customerId = customerId;
    this.name = name;
    this.owner = owner;
    this.version = version;
  }
}

interface IdempotencyRecord {
  readonly fingerprint: string;
  readonly result: Record<string, unknown>;
}

export class MockCrmAdapter {
  readonly ref = "adapter://crm/rest-v1";

  // 客户不存在与越权访问必须返回完全相同的文案。
  // 一旦措辞有差异，攻击者就能用报错内容枚举出哪些客户编号真实存在。
  static readonly HIDDEN_MESSAGE = "客户不存在或不在你的负责范围内";

  readonly #customers = new Map<string, Customer>();
  // 幂等流水：key -> (参数指纹, 返回结果)
  readonly #idempotency = new Map<string, IdempotencyRecord>();

  constructor() {
    this.#customers.set("C-1001", new Customer("C-1001", "华南制造", "U-1001", 3));
    this.#customers.set("C-1002", new Customer("C-1002", "北方物流", "U-1002", 1));
    this.#customers.set("C-1003", new Customer("C-1003", "海外贸易", "U-1001", 5));
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- 适配器逻辑与 Python 版一样是同步的；接口强制 Promise（D-11），这里刻意不塞一个假的 await
  async execute(ctx: ExecutionContext): Promise<Record<string, unknown>> {
    const params = { ...ctx.params };

    const key = ctx.idempotencyKey;
    if (key === null || key === "") {
      throw new ValidationError("写操作必须携带幂等键（Idempotency-Key）");
    }

    // 幂等键冲突检测用：同一键对应不同业务意图时必须拒绝，不能静默返回旧结果。
    const fingerprint = canonicalDigest(params);
    const recorded = this.#idempotency.get(key);
    if (recorded !== undefined) {
      if (recorded.fingerprint !== fingerprint) {
        throw new IdempotencyConflict(
          "同一幂等键提交了不同参数，已拒绝；请使用新的幂等键发起新指令",
        );
      }
      // 重放：返回首次结果，不产生第二次业务副作用
      return recorded.result;
    }

    const customerId = String(params["customer_id"]);
    const customer = this.#customers.get(customerId);
    if (customer === undefined) {
      // 用 FORBIDDEN 而不是 NOT_FOUND：不泄露"这个客户 ID 是否存在"，
      // 否则可以拿越权拒绝与否来枚举客户编号。
      throw new Forbidden(MockCrmAdapter.HIDDEN_MESSAGE);
    }

    // 第二层过滤：归属来自源系统数据，与调用人范围比对
    if (!ctx.withinScope("customer_owner", customer.owner)) {
      throw new Forbidden(MockCrmAdapter.HIDDEN_MESSAGE);
    }

    const expectedVersion = Number(params["expected_version"]);
    if (customer.version !== expectedVersion) {
      throw new VersionConflict(
        `客户记录已被修改（当前版本 ${String(customer.version)}，你提交的是 ${String(expectedVersion)}）；` +
          "请重新读取后再提交",
      );
    }

    const note = String(params["note"]);
    const noteId = `N-${customer.customerId}-${String(customer.version + 1)}`;
    customer.notes.push({ note_id: noteId, text: note, author: ctx.actor.subjectId });
    customer.version += 1;

    const result: Record<string, unknown> = {
      customer_id: customer.customerId,
      new_version: customer.version,
      note_id: noteId,
    };
    this.#idempotency.set(key, { fingerprint, result });
    return result;
  }

  // ---- 测试用观测点 ----
  noteCount(customerId: string): number {
    return this.#requireCustomer(customerId).notes.length;
  }

  versionOf(customerId: string): number {
    return this.#requireCustomer(customerId).version;
  }

  #requireCustomer(customerId: string): Customer {
    const customer = this.#customers.get(customerId);
    if (customer === undefined) {
      // 对应 Python 的 self._customers[customer_id]（缺失即 KeyError）
      throw new Error(`未在 mock CRM 中登记的客户：${customerId}`);
    }
    return customer;
  }
}
