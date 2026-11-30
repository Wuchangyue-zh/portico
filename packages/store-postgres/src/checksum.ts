/**
 * 迁移 checksum 的换行归一（§15 第 2 条 / S-10）。
 *
 * 问题：Windows 上 git 的 autocrlf 会让同一个迁移文件在不同检出方式下得到不同
 * 字节，从另一台机器部署时就会被误判为"迁移被改动"，直接拒绝启动。规范化只
 * 影响换行符，不改任何 SQL 内容。
 *
 * 兼容性（本轮实测确认）：本地库里 `0001`、`0002` 两条记录的 checksum 是按
 * **LF** 算出来的（工作区检出就是 LF），与规范化后的算法结果完全相同。所以
 * 既不丢已有记录，也不需要额外的"两种算法任一匹配"兜底。为了不让未来的
 * CRLF 检出再次踩坑，仍然保留原始字节的匹配作为兼容分支（见 checksumMatches）。
 */
import { createHash } from "node:crypto";

/** 只把 CRLF 换成 LF。独立的 CR（老式 Mac 换行）也一并规范，它同样不该影响 checksum。 */
export function normalizeNewlines(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

/** 规范化后计算 sha256。 */
export function checksumOf(text: string): string {
  return createHash("sha256").update(normalizeNewlines(text), "utf8").digest("hex");
}

/** 原始字节的 sha256。只用于兼容旧记录，新写入一律用 checksumOf。 */
export function rawChecksumOf(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * 已记录的 checksum 与当前文件是否匹配。
 *
 * 三种算法任一匹配即可（§15 第 2 条）：
 *   1. **规范化后**（CRLF → LF）——新记录一律用这个；
 *   2. **文件原始字节**——兼容"在 CRLF 检出上跑过迁移、库里记的是 CRLF 版本"；
 *   3. **强制转成 CRLF 后的原始字节**——反过来：库里记的是 CRLF 版本、而现在
 *      的文件是 LF 检出。
 *
 * 后两种只是读旧记录，**绝不改写**库里已有的 checksum。
 */
export function checksumMatches(stored: string, text: string): boolean {
  if (stored === checksumOf(text) || stored === rawChecksumOf(text)) {
    return true;
  }
  // 反过来：库里记的是 CRLF 版本、当前文件是 LF 检出
  const asCrlf = normalizeNewlines(text).replace(/\n/g, "\r\n");
  return stored === rawChecksumOf(asCrlf);
}
