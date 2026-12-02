/**
 * 随机令牌与哈希：会话 ID、CSRF 令牌、一次性登录令牌。
 *
 * 原文 256 位随机（base64url，43 个字符），库里只存 sha256 的十六进制。
 * 库被拖走时拿不到能直接用的会话或登录链接。
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

export const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export function newToken(): string {
  return randomBytes(32).toString("base64url");
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function isWellFormedToken(value: unknown): value is string {
  return typeof value === "string" && TOKEN_PATTERN.test(value);
}

/** 常数时间比较两个十六进制哈希。 */
export function hashesEqual(left: string, right: string): boolean {
  const a = Buffer.from(left, "utf8");
  const b = Buffer.from(right, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}
