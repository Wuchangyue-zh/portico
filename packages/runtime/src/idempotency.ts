/**
 * 幂等键的格式约束（D-34）。
 *
 * 键由模型自填。之前唯一的约束是"非空"，一个 900KB 的字符串也能进适配器的内存流水；
 * 现在长度与字符集在这里定死，网关注入点与 MCP 注入的 schema 用的是同一份定义。
 *
 * 单独成文件是为了避免 gateway ↔ mcp/server 的循环引用（两边都要用这几个常量）。
 */

/** 幂等键在工具参数里的字段名。只对有副作用的能力出现（D-22）。 */
export const IDEMPOTENCY_KEY_PARAM = "idempotency_key";

export const MAX_IDEMPOTENCY_KEY_LENGTH = 128;

/** 只允许 ASCII 字母、数字与 `.` `_` `:` `-`：既能放进请求头，也不含任何分隔歧义。 */
export const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:-]+$/;

export function isValidIdempotencyKey(key: unknown): key is string {
  return (
    typeof key === "string" &&
    key.length >= 1 &&
    key.length <= MAX_IDEMPOTENCY_KEY_LENGTH &&
    IDEMPOTENCY_KEY_PATTERN.test(key)
  );
}
