/**
 * Mock ERP 适配器 —— 模拟"源系统只有服务账号、没有用户级委托"的典型遗留系统。
 *
 * 这里刻意做成两层过滤：
 *     第一层（网关 policy）算出 ctx.dataScope
 *     第二层（本文件）用 ctx.dataScope 再过滤一次
 * 不是冗余——第一层可能被改错，第二层是最后一道防线，且它离数据最近。
 *
 * 翻页游标的设计约束（对应 poc-python-final:poc/src/portico_poc/adapters/mock_erp.py）：
 *     - keyset 游标：记录上一页最后一行的 (order_date, order_id)，按稳定排序向后取，
 *       不用 offset——源数据在翻页期间新增或删除时，offset 会漏行或重复。
 *     - 游标**不携带任何权限信息**。每一页的数据范围都由当次 ctx 重新计算，
 *       所以即使游标被伪造，最多也只能改变"从哪一行开始"，不可能扩大可见范围。
 *     - 游标与"调用人 + 数据范围 + 查询条件"绑定并做 HMAC 签名。换人、换条件、
 *       权限范围变化或被篡改，一律按 VALIDATION_ERROR 拒绝，要求从第一页重查。
 *
 * 第 3 步只移植实现；翻页的 12 项测试（test_erp_pagination.py）留到第 4 步。
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

import { Forbidden, ValidationError } from "@portico/runtime";
import type { ExecutionContext } from "@portico/runtime";

import { canonicalDigest } from "./canonical.ts";

const MAX_SPAN_DAYS = 90;

// 不参与游标绑定的参数：cursor 本身，以及允许翻页途中调整的 page_size
const UNBOUND_PARAMS: ReadonlySet<string> = new Set(["cursor", "page_size"]);

// 篡改、换人、换条件统一用同一句话，不向调用方透露具体是哪一项不匹配
const CURSOR_ERROR = "游标无效或与本次查询条件不匹配；请去掉 cursor 从第一页重新查询";

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAY_MS = 86_400_000;

/**
 * 游标每段只允许 base64url 字符集（D-13）。
 * 与令牌同理：签名用 "ascii" 编码，同低字节的非 ASCII 字符会得到相同的签名输入。
 */
const BASE64URL_SEGMENT = /^[A-Za-z0-9_-]+$/;

interface Order {
  readonly order_id: string;
  readonly order_date: string;
  readonly region: string;
  readonly customer_id: string;
  readonly amount_cny: number;
  readonly status: string;
  readonly owner: string;
}

function parseIsoDate(text: string): number {
  // 不用 new Date(string)：它在不同时区与格式下行为不一致。
  // 先做正则校验，再用 Date.UTC 校验日历合法性（例如 2026-02-30 不合法）。
  const match = ISO_DATE.exec(text);
  if (match === null) {
    throw new Error(`不是 YYYY-MM-DD：${text}`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const utc = new Date(Date.UTC(year, month - 1, day));
  if (
    utc.getUTCFullYear() !== year ||
    utc.getUTCMonth() !== month - 1 ||
    utc.getUTCDate() !== day
  ) {
    throw new Error(`不是合法的日期：${text}`);
  }
  return utc.getTime();
}

function formatIsoDate(utcMs: number): string {
  return new Date(utcMs).toISOString().slice(0, 10);
}

/** 取可选字符串参数：缺失与 null 视为未传，其它非字符串类型直接拒绝。 */
function optionalText(value: unknown): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw new ValidationError("参数类型错误：期望字符串");
  }
  return value;
}

function base64url(raw: Uint8Array | string): string {
  return Buffer.from(raw).toString("base64url");
}

/** 按 Unicode 码点比较字符串，与 Python 的 str 排序一致；JS 的 `<` 比的是 UTF-16 码元。 */
function compareCodePoints(left: string, right: string): number {
  const a = Array.from(left);
  const b = Array.from(right);
  const shared = Math.min(a.length, b.length);
  for (let index = 0; index < shared; index += 1) {
    const x = a[index]?.codePointAt(0) ?? 0;
    const y = b[index]?.codePointAt(0) ?? 0;
    if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return a.length - b.length;
}

function unbase64url(text: string): string {
  return Buffer.from(text, "base64url").toString("utf8");
}

/** 常数时间比较；长度不等直接判否（timingSafeEqual 在长度不等时会抛）。 */
function signatureMatches(left: string, right: string): boolean {
  const a = Buffer.from(left, "utf8");
  const b = Buffer.from(right, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

function buildOrders(): Order[] {
  // 固定种子生成订单，保证测试可复现。三个区域，其中一个无人有权限。
  const regions = ["south-china", "north-china", "overseas"];
  const statuses = ["paid", "shipped", "created", "cancelled"];
  const orders: Order[] = [];
  const baseDay = parseIsoDate("2026-11-01");

  for (let index = 0; index < 90; index += 1) {
    orders.push({
      order_id: `ORD-${String(1000 + index).padStart(4, "0")}`,
      // 与 Python 的 base_day + timedelta(days=i % 21) 等价；用 UTC 计算，不受本机时区影响
      order_date: formatIsoDate(baseDay + (index % 21) * DAY_MS),
      region: regions[index % regions.length] ?? "",
      customer_id: `C-${String(2000 + index).padStart(4, "0")}`,
      amount_cny: 1200 + ((index * 137) % 8800),
      status: statuses[index % statuses.length] ?? "",
      owner: `U-${String(1001 + (index % 3))}`,
    });
  }
  return orders;
}

export class MockErpAdapter {
  readonly ref = "adapter://erp/rest-v2";
  readonly #orders: Order[];
  readonly #cursorKey: Uint8Array;
  upstreamCalls = 0;

  /**
   * cursorKey 用于签名翻页游标。
   *
   * 缺省为进程内随机密钥：进程重启后旧游标失效，调用方从第一页重查即可。
   * 多实例部署时所有实例必须共享同一把密钥（从机密存储加载）。
   */
  constructor(options: { cursorKey?: Uint8Array } = {}) {
    this.#orders = buildOrders();
    this.#cursorKey = options.cursorKey ?? randomBytes(32);
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- 适配器逻辑与 Python 版一样是同步的；接口强制 Promise（D-11），这里刻意不塞一个假的 await
  async execute(ctx: ExecutionContext): Promise<Record<string, unknown>> {
    const params = ctx.params;
    this.#checkBusinessRules(params);

    const start = parseIsoDate(optionalText(params["start_date"]) ?? "");
    const end = parseIsoDate(optionalText(params["end_date"]) ?? "");
    const statusFilter = optionalText(params["status"]);
    const pageSize = params["page_size"] === undefined ? 30 : Number(params["page_size"]);

    // ---- 第二层过滤：范围来自可信的 ctx，不来自 params ----
    const allowedRegions = ctx.scoped("region");
    if (allowedRegions.size === 0) {
      // 适配器自己也 fail-closed，不指望网关一定记得检查
      throw new Forbidden("适配器未能确定调用人的区域范围");
    }

    // 若调用方显式指定了区域，只可能是网关已校验为子集；这里再交一次
    const requestedRegion = optionalText(params["region"]);
    if (requestedRegion !== undefined && !ctx.withinScope("region", requestedRegion)) {
      throw new Forbidden(`区域 ${requestedRegion} 不在调用人授权范围内`);
    }

    const binding = this.#binding(ctx, allowedRegions);
    const after = this.#decodeCursor(params["cursor"], binding);

    this.upstreamCalls += 1;

    const matched = this.#orders.filter((order) => {
      if (!allowedRegions.has(order.region)) {
        return false;
      }
      if (requestedRegion !== undefined && order.region !== requestedRegion) {
        return false;
      }
      const orderDay = parseIsoDate(order.order_date);
      if (orderDay < start || orderDay > end) {
        return false;
      }
      return statusFilter === undefined || order.status === statusFilter;
    });

    matched.sort((left, right) => {
      if (left.order_date !== right.order_date) {
        return left.order_date < right.order_date ? -1 : 1;
      }
      return left.order_id < right.order_id ? -1 : left.order_id > right.order_id ? 1 : 0;
    });
    const total = matched.length;

    // keyset：只取严格排在上一页最后一行的键之后的行
    const remaining =
      after === null
        ? matched
        : matched.filter((order) => {
            return (
              order.order_date > after.order_date ||
              (order.order_date === after.order_date && order.order_id > after.order_id)
            );
          });

    const page = remaining.slice(0, pageSize);
    const lastRow = page[page.length - 1];
    const nextCursor =
      remaining.length > pageSize && lastRow !== undefined
        ? this.#encodeCursor(lastRow, binding)
        : null;

    return {
      rows: page,
      total,
      amount_scope: "tax_included_cny",
      next_cursor: nextCursor,
    };
  }

  // ---- 翻页游标 ----

  /** 游标绑定的上下文指纹：谁在查、能看哪些区域、按什么条件查。 */
  #binding(ctx: ExecutionContext, allowedRegions: ReadonlySet<string>): string {
    // 用 Object.fromEntries 而不是 query[key] = value：后者对 "__proto__" 会走 setter，
    // 那个参数会从绑定里消失，不同查询算出同一个指纹（与 canonical.ts 同一个坑）。
    const query = Object.fromEntries(
      Object.entries(ctx.params).filter(([key]) => !UNBOUND_PARAMS.has(key)),
    );
    // 用适配器自己的 ref 做命名空间，而不是 ctx.contract：游标由本适配器签发和验证，
    // 不应依赖调用方是否传了契约对象（P04 的直连适配器用例就不传）。
    const material = {
      adapter: this.ref,
      org: ctx.actor.orgId,
      sub: ctx.actor.subjectId,
      // 码点排序，与 Python 的 sorted() 一致；默认 sort 比的是 UTF-16 码元
      regions: [...allowedRegions].sort(compareCodePoints),
      query,
    };
    return canonicalDigest(material).slice(0, 32);
  }

  #sign(body: string): string {
    return base64url(createHmac("sha256", this.#cursorKey).update(body, "ascii").digest().subarray(0, 16));
  }

  #encodeCursor(lastRow: Order, binding: string): string {
    // 与 Python 的 json.dumps(payload, separators=(",", ":")) 逐字节一致：
    // 键序按字面量（k 在前），分隔符紧凑，非 ASCII 不转义。游标是内部不透明串，
    // 与 Python 版字节一致便于两边对照排错。
    const payload = { k: [lastRow.order_date, lastRow.order_id], b: binding };
    const body = base64url(JSON.stringify(payload));
    return `${body}.${this.#sign(body)}`;
  }

  #decodeCursor(
    cursor: unknown,
    binding: string,
  ): { order_date: string; order_id: string } | null {
    if (cursor === undefined || cursor === null) {
      return null;
    }
    try {
      // 类型检查也放进 try：游标不是字符串时同样只回一句统一的话，
      // 不然调用方能靠报错区分"类型不对"与"签名/条件不对"。
      const cursorText = optionalText(cursor);
      if (cursorText === undefined) {
        return null;
      }
      const parts = cursorText.split(".");
      if (parts.length !== 2) {
        throw new Error("bad cursor");
      }
      const body = parts[0] ?? "";
      const signature = parts[1] ?? "";
      // D-13：先卡字符集再验签。ascii 编码会截掉高位字节，
      // 同低字节的非 ASCII 字符能拼出一个"签名正确"的变形游标。
      if (!BASE64URL_SEGMENT.test(body) || !BASE64URL_SEGMENT.test(signature)) {
        throw new Error("bad charset");
      }
      // 先验签再解析：未验签的内容一个字节都不信
      if (!signatureMatches(signature, this.#sign(body))) {
        throw new Error("bad signature");
      }
      const data = JSON.parse(unbase64url(body)) as Record<string, unknown>;
      if (data["b"] !== binding) {
        throw new Error("binding mismatch");
      }
      const key = data["k"];
      if (!Array.isArray(key) || key.length !== 2) {
        throw new Error("bad key");
      }
      const orderDate: unknown = key[0];
      const orderId: unknown = key[1];
      if (typeof orderDate !== "string" || typeof orderId !== "string") {
        throw new Error("bad key");
      }
      return { order_date: orderDate, order_id: orderId };
    } catch {
      // 不带原始异常：避免把"是签名错还是条件变了"透露给调用方
      throw new ValidationError(CURSOR_ERROR, { details: { field: "cursor" } });
    }
  }

  /** 业务规则校验。这些规则无法用 JSON Schema 表达，只能在这里做。 */
  #checkBusinessRules(params: Readonly<Record<string, unknown>>): void {
    let start: number;
    let end: number;
    try {
      start = parseIsoDate(String(params["start_date"]));
      end = parseIsoDate(String(params["end_date"]));
    } catch (cause) {
      throw new ValidationError("日期格式应为 YYYY-MM-DD", { cause });
    }

    if (end < start) {
      throw new ValidationError("end_date 不能早于 start_date");
    }

    const span = (end - start) / DAY_MS;
    if (span > MAX_SPAN_DAYS) {
      throw new ValidationError(
        `查询跨度 ${String(span)} 天超过上限 ${String(MAX_SPAN_DAYS)} 天；请拆分区间或改用汇总能力`,
      );
    }
  }
}
