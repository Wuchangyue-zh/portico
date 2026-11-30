/**
 * 规范化 JSON：递归排序键之后序列化。
 *
 * 对应 Python 的 `json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)`。
 * JS 的 JSON.stringify 不排序键，直接用它做摘要会让"键顺序不同、语义相同"的两份参数
 * 得到不同指纹/游标绑定——翻页游标会莫名失效，幂等键会误判冲突。
 * 分隔符与 ensure_ascii 两边一致：JSON.stringify 默认就是紧凑分隔符，且不转义非 ASCII。
 */
import { createHash } from "node:crypto";

function sortKeysRecursively(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortKeysRecursively);
  }
  if (value !== null && typeof value === "object") {
    const source = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      sorted[key] = sortKeysRecursively(source[key]);
    }
    return sorted;
  }
  return value;
}

/** 规范化 JSON 字符串。 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeysRecursively(value));
}

/** 规范化 JSON 的 sha256 十六进制摘要。 */
export function canonicalDigest(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value), "utf8").digest("hex");
}
