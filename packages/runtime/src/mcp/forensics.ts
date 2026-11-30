/**
 * 归属头取证（对应 `poc-python-final:poc/deploy/entry_with_header_log.py`）。
 *
 * 用途仅限 M1 取证：确认 Obot 到底注入了哪些 `X-Obot-*` 头、网关密钥有没有带对。
 * **不记录密钥的值**——只记 absent / ok / wrong 三态，这把密钥在别的系统里还要用。
 *
 * 这是纯函数，放在 runtime 里是为了能被单元测试覆盖；真正的 HTTP 包装在
 * `scripts/mcp-forensics.ts`。
 */
import { HDR_GATEWAY_SECRET, secretMatches } from "../integrations/obot.ts";

/** 网关密钥的判定结果。**故意不保留原值**。 */
export type GatewaySecretState = "absent" | "ok" | "wrong";

export interface AttributionProbe {
  /** 只包含 `x-obot-*` 头，键名小写。 */
  readonly headers: Readonly<Record<string, string>>;
  readonly gateway_secret: GatewaySecretState;
  readonly method: string;
  readonly path: string;
}

const OBOT_PREFIX = "x-obot-";

/**
 * 从原始请求头里提取归属信息。
 *
 * 走 `rawHeaders` 而不是 `req.headers`：后者已被 Node 合并过重复头，
 * 取证需要的正是"原始来了什么"。同名头出现多次时保留**第一个**并标注数量，
 * 因为重复头本身就是要发现的问题（D-30 会拒绝它）。
 */
export function probeAttribution(
  rawHeaders: readonly string[],
  gatewaySecret: string,
  method: string,
  path: string,
): AttributionProbe {
  const headers: Record<string, string> = {};
  const counts = new Map<string, number>();

  for (let index = 0; index + 1 < rawHeaders.length; index += 2) {
    const name = (rawHeaders[index] ?? "").toLowerCase();
    if (!name.startsWith(OBOT_PREFIX)) {
      continue;
    }
    counts.set(name, (counts.get(name) ?? 0) + 1);
    if (!Object.hasOwn(headers, name)) {
      headers[name] = rawHeaders[index + 1] ?? "";
    }
  }

  // 重复头用后缀标出来：取证时一眼能看到"这个头来了两次"
  for (const [name, count] of counts) {
    if (count > 1) {
      headers[`${name}__count`] = String(count);
    }
  }

  let presented = "";
  for (let index = 0; index + 1 < rawHeaders.length; index += 2) {
    if ((rawHeaders[index] ?? "").toLowerCase() === HDR_GATEWAY_SECRET) {
      presented = rawHeaders[index + 1] ?? "";
      break;
    }
  }

  return {
    headers,
    gateway_secret:
      presented === ""
        ? "absent"
        : secretMatches(presented, gatewaySecret)
          ? "ok"
          : "wrong",
    method,
    path,
  };
}

/** 把探针结果写成一行（人类可读的前缀 + JSON）。 */
export function formatAttributionProbe(probe: AttributionProbe, timestamp: string): string {
  return `ATTRIBUTION ${JSON.stringify({ ...probe.headers, ...{
    _gateway_secret: probe.gateway_secret,
    _method: probe.method,
    _path: probe.path,
    _ts: timestamp,
  } })}`;
}
