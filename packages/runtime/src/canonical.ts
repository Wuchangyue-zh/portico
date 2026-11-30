/**
 * 规范化 JSON：递归排序键之后序列化。
 *
 * 对应 Python 的 `json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)`。
 * 这份序列化的结果会进翻页游标的绑定摘要和写入幂等的参数指纹，所以
 * "语义相同 ⇒ 字节相同"与"语义不同 ⇒ 字节不同"都必须成立。
 *
 * 为什么手写序列化而不是 `JSON.stringify(排序后的对象)`：
 *   1. `JSON.stringify` 按 ECMAScript 的属性顺序输出，整数形式的键（"9"、"10"）
 *      会被强制按数值升序排在最前，覆盖掉我们排好的顺序；Python 的 sort_keys
 *      把这些键当字符串按码点排（"10" < "9"），两边会不一致。
 *   2. 普通对象上 `obj["__proto__"] = v` 会走 setter 改掉原型，这个键随后从输出里消失，
 *      不同的请求会得到同一个指纹。
 * 手写输出对键的顺序有完全控制权，两个问题一起解决。
 *
 * 数值（D-20 / 设计 §12 第 3 条）：
 *   - 绝对值超过 2^53-1 的整数一律抛 ValidationError。JS 的 Number 存不下这么大的
 *     整数，两个不同的值会塌缩成同一个数，从而得到同一个摘要——幂等键就会把两次
 *     不同的请求当成重放。契约里所有 integer 参数都必须有 `maximum ≤ 2^53-1`。
 *   - `1` 与 `1.0` 在 JS 里是同一个值，Python 会分别输出 `1` 与 `1.0`。这是 TS 进程内
 *     的规则，不跨语言比对，按设计不再处理。
 */
import { createHash } from "node:crypto";

import { ValidationError } from "./errors.ts";

/** JS 能精确表示的最大整数。超过它的整数在 Number 里会塌缩。 */
export const MAX_SAFE_INTEGER = Number.MAX_SAFE_INTEGER;

/**
 * 按 Unicode 码点比较字符串。
 *
 * 不能直接用 `<` 或 Array#sort 的默认比较：它们比的是 UTF-16 码元，遇到星平面字符
 * （例如 emoji）时顺序会与 Python 的 str 比较相反。
 */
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

/** Python 的 sort_keys 把所有键当字符串按码点排，不因为键长得像数字就按数值排。 */
function sortedKeys(value: Record<string, unknown>): string[] {
  return Object.keys(value).sort(compareCodePoints);
}

function serialize(value: unknown): string {
  if (value === null) {
    return "null";
  }

  switch (typeof value) {
    case "string":
      return JSON.stringify(value);
    case "number": {
      // D-20：超过 2^53-1 的整数在 Number 里已经丢失精度，不同值会得到同一摘要
      if (Number.isInteger(value) && Math.abs(value) > MAX_SAFE_INTEGER) {
        throw new ValidationError(
          `数值超出可精确表示的范围（|value| > 2^53-1）：${String(value)}；` +
            "契约必须给该参数设置 maximum ≤ 9007199254740991",
        );
      }
      // NaN / Infinity 在 JSON 里没有表示，Python 会写 NaN（非法 JSON），
      // JSON.stringify 写 null。两边都不该出现在业务参数里，按 JSON 的标准做法写 null。
      return Number.isFinite(value) ? JSON.stringify(value) : "null";
    }
    case "boolean":
      return value ? "true" : "false";
    case "object": {
      if (Array.isArray(value)) {
        // 稀疏数组会序列化出空槽（"[,1]"），不是合法 JSON。
        for (let index = 0; index < value.length; index += 1) {
          if (!Object.hasOwn(value, index)) {
            throw new TypeError("无法规范化序列化的值：稀疏数组");
          }
        }
        return `[${value.map((item: unknown) => serialize(item)).join(",")}]`;
      }
      const prototype = Object.getPrototypeOf(value) as { constructor?: { name?: string } } | null;
      if (prototype !== Object.prototype && prototype !== null) {
        // Date、Map、Set、类实例在这里都会被序列化成 {}（JSON.stringify 的默认行为），
        // 不同的值塌缩成同一个字符串，指纹就废了。宁可报错。
        const name = prototype.constructor?.name ?? "未知类型";
        throw new TypeError(`无法规范化序列化的值：只接受普通对象与数组，收到 ${name}`);
      }
      const record = value as Record<string, unknown>;
      const fields = sortedKeys(record).map(
        (key) => `${JSON.stringify(key)}:${serialize(record[key])}`,
      );
      return `{${fields.join(",")}}`;
    }
    default:
      // undefined / function / symbol / bigint：JSON 与其说没有表示，不如说不该出现在
      // 参与摘要的数据里。静默丢弃会让不同请求得到同一个指纹，所以直接报错。
      throw new TypeError(`无法规范化序列化的值：${typeof value}`);
  }
}

/** 规范化 JSON 字符串。 */
export function canonicalJson(value: unknown): string {
  return serialize(value);
}

/** 规范化 JSON 的 sha256 十六进制摘要。 */
export function canonicalDigest(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value), "utf8").digest("hex");
}
