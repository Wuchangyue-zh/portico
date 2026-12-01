/**
 * 生成机器人签断言用的密钥对：`pnpm bot:keygen [kid]`。
 *
 * 默认**直接写进 .env**（不打印私钥，避免私钥出现在终端记录或聊天里）：
 *   - PORTICO_BOT_SIGNING_KEY       私钥 JWK，只给机器人服务
 *   - PORTICO_ASSERTION_PUBLIC_KEYS 公钥 JWKS，给 Portico
 * .env 里已经有这两项时拒绝覆盖（防止误把正在用的密钥换掉），除非加 --force。
 *
 * 机器人与 Portico 分机部署时：私钥只放机器人那台，公钥那一行复制到 Portico 的配置里。
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

import { generateBotKeyPair } from "@portico/im-bot";

const ENV_FILE = resolve(process.cwd(), ".env");
const PRIVATE_VAR = "PORTICO_BOT_SIGNING_KEY";
const PUBLIC_VAR = "PORTICO_ASSERTION_PUBLIC_KEYS";

const args = process.argv.slice(2);
const force = args.includes("--force");
const kid = args.find((arg) => !arg.startsWith("--")) ?? `bot-${new Date().toISOString().slice(0, 10)}`;

const existing = existsSync(ENV_FILE) ? readFileSync(ENV_FILE, "utf8") : "";
const eol = existing.includes("\r\n") ? "\r\n" : "\n";
const lines = existing === "" ? [] : existing.split(/\r?\n/);
const isSet = (name: string): boolean => lines.some((line) => new RegExp(`^${name}=\\S`).test(line));

if (!force && (isSet(PRIVATE_VAR) || isSet(PUBLIC_VAR))) {
  console.error(`.env 里已经有 ${PRIVATE_VAR} 或 ${PUBLIC_VAR}，未做任何修改。确实要换新密钥请加 --force。`);
  process.exit(1);
}

const pair = await generateBotKeyPair(kid);
const kept = lines.filter((line) => !line.startsWith(`${PRIVATE_VAR}=`) && !line.startsWith(`${PUBLIC_VAR}=`));
while (kept.length > 0 && kept.at(-1) === "") {
  kept.pop();
}
kept.push(
  `${PRIVATE_VAR}=${JSON.stringify(pair.privateJwk)}`,
  `${PUBLIC_VAR}=${JSON.stringify(pair.publicJwks)}`,
  "",
);
writeFileSync(ENV_FILE, kept.join(eol), { encoding: "utf8", mode: 0o600 });

console.error(`已写入 .env：${PRIVATE_VAR}（私钥，kid=${kid}）与 ${PUBLIC_VAR}（公钥）。私钥未打印。`);
