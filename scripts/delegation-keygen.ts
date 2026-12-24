/**
 * 委托令牌密钥（Portico → 旧系统，首个真实模块设计 §4.1）：`pnpm delegation:keygen [kid] [--force]`。
 *
 *   - 私钥写进 .env 的 PORTICO_DELEGATION_SIGNING_KEY，**不打印**；已经有了就拒绝覆盖，除非加 --force。
 *   - 公钥打印到标准输出，是一行 `PORTICO_PUBLIC_KEYS=...`，原样配到旧系统（platform_management_api）的
 *     环境变量里。公钥不是秘密，打印出来没关系。
 *
 * `pnpm delegation:keygen --show-public`：从 .env 里已有的私钥重新算出公钥那一行，不改 .env。
 *
 * 换密钥（轮换）的顺序：先把新公钥**加进**旧系统的 PORTICO_PUBLIC_KEYS（keys 数组里两把并存），
 * 再用 --force 换 Portico 的私钥，确认调用正常后再从旧系统删掉旧公钥。
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseEnv } from "node:util";

import { DelegationSignerError, generateDelegationKeyPair, publicJwksFromPrivate } from "@portico/adapter-kf";

const ENV_FILE = resolve(process.cwd(), ".env");
const PRIVATE_VAR = "PORTICO_DELEGATION_SIGNING_KEY";
const LEGACY_VAR = "PORTICO_PUBLIC_KEYS";

const args = process.argv.slice(2);
const force = args.includes("--force");
const showPublic = args.includes("--show-public");
const kid = args.find((arg) => !arg.startsWith("--")) ?? `portico-${new Date().toISOString().slice(0, 10)}`;

const existing = existsSync(ENV_FILE) ? readFileSync(ENV_FILE, "utf8") : "";

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

function legacyLine(jwks: unknown): string {
  return LEGACY_VAR + "=" + JSON.stringify(jwks);
}

if (showPublic) {
  const raw = parseEnv(existing)[PRIVATE_VAR] ?? "";
  if (raw === "") {
    fail(`.env 里没有 ${PRIVATE_VAR}。先运行 pnpm delegation:keygen。`);
  }
  let jwk: unknown;
  try {
    jwk = JSON.parse(raw);
  } catch {
    fail(`${PRIVATE_VAR} 不是合法的 JSON`);
  }
  try {
    console.log(legacyLine(publicJwksFromPrivate(jwk)));
  } catch (error) {
    fail(error instanceof DelegationSignerError ? error.message : "无法从私钥算出公钥");
  }
  process.exit(0);
}

const eol = existing.includes("\r\n") ? "\r\n" : "\n";
const lines = existing === "" ? [] : existing.split(/\r?\n/);
const alreadySet = lines.some((line) => line.startsWith(PRIVATE_VAR + "=") && line.length > PRIVATE_VAR.length + 1);
if (alreadySet && !force) {
  fail(
    `.env 里已经有 ${PRIVATE_VAR}，未做任何修改。` +
      "要看它对应的公钥用 --show-public；确实要换新密钥请加 --force（先看文件开头的轮换顺序）。",
  );
}

let pair: Awaited<ReturnType<typeof generateDelegationKeyPair>>;
try {
  pair = await generateDelegationKeyPair(kid);
} catch (error) {
  fail(error instanceof DelegationSignerError ? error.message : "生成密钥失败");
}
const kept = lines.filter((line) => !line.startsWith(PRIVATE_VAR + "="));
while (kept.length > 0 && kept.at(-1) === "") {
  kept.pop();
}
kept.push(PRIVATE_VAR + "=" + JSON.stringify(pair.privateJwk), "");
writeFileSync(ENV_FILE, kept.join(eol), { encoding: "utf8", mode: 0o600 });

console.error(`已写入 .env：${PRIVATE_VAR}（私钥，kid=${kid}），私钥未打印。`);
console.error("下面这一行是公钥，原样配到旧系统 platform_management_api 的环境变量里：");
console.log(legacyLine(pair.publicJwks));
