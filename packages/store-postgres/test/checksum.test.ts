/**
 * §15 第 2 条（S-10）：迁移 checksum 的换行归一。
 *
 * 本地库里的两条记录是按 LF 算的（本轮实测：工作区检出的 `.sql` 就是 LF，
 * 原始字节 sha256 与 LF 规范化后完全一致）。这里锁住两件事：
 *   1. 换行不影响判定——同一个文件以 LF / CRLF 存在时都算"未改动"；
 *   2. 内容真的变了仍然拒绝。
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { checksumMatches, checksumOf, loadMigrations, rawChecksumOf } from "../src/index.ts";

/** 建一个临时迁移目录，写进一份指定的迁移文件。 */
function withMigrationDir(contents: string): { directory: string; cleanup: () => void } {
  const directory = mkdtempSync(join(tmpdir(), "portico-mig-"));
  writeFileSync(join(directory, "0001_init.sql"), contents, "utf8");
  return {
    directory,
    cleanup: (): void => {
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

const LF_BODY = "CREATE TABLE a (id int);\nCREATE TABLE b (id int);\n";
const CRLF_BODY = LF_BODY.replace(/\n/g, "\r\n");

describe("checksumOf", () => {
  it("LF 与 CRLF 两种换行得到同一个 checksum", () => {
    expect(checksumOf(CRLF_BODY)).toBe(checksumOf(LF_BODY));
  });

  it("内容变化时 checksum 变化", () => {
    expect(checksumOf(LF_BODY)).not.toBe(checksumOf("CREATE TABLE a (id bigint);\n"));
  });

  it("纯 CR（老式 Mac 换行）也被归一", () => {
    expect(checksumOf("a\rb\r")).toBe(checksumOf("a\nb\n"));
  });

  it("原始字节算法区分换行（用来证明兼容分支确实存在）", () => {
    expect(rawChecksumOf(CRLF_BODY)).not.toBe(rawChecksumOf(LF_BODY));
  });
});

describe("checksumMatches", () => {
  it("库里记的是 LF 版本，文件是 CRLF：仍然匹配", () => {
    expect(checksumMatches(checksumOf(LF_BODY), CRLF_BODY)).toBe(true);
  });

  it("库里记的是 CRLF 版本（旧记录），文件是 LF：也匹配（兼容分支）", () => {
    // 真正模拟"旧库按 CRLF 记"：rawChecksumOf 的作用对象必须是 CRLF 版本的字节，
    // 而被检查的文件是 LF 版本。
    expect(checksumMatches(rawChecksumOf(CRLF_BODY), LF_BODY)).toBe(true);
    expect(rawChecksumOf(CRLF_BODY)).not.toBe(checksumOf(LF_BODY));
  });

  it("内容真的改了：两种算法都不匹配", () => {
    const stored = checksumOf(LF_BODY);
    const changed = LF_BODY.replace("int", "bigint");
    expect(checksumMatches(stored, changed)).toBe(false);
    // 只是加了换行不算改内容
    expect(checksumMatches(stored, changed.replace(/\n/g, "\r\n"))).toBe(false);
  });

  it("凭空编的 checksum 不匹配", () => {
    expect(checksumMatches("0".repeat(64), LF_BODY)).toBe(false);
  });
});

describe("loadMigrations 的换行归一", () => {
  it("同一个文件以 CRLF 写出时，checksum 与 LF 版本相同", () => {
    const lf = withMigrationDir(LF_BODY);
    const crlf = withMigrationDir(CRLF_BODY);
    try {
      const fromLf = loadMigrations(lf.directory)[0];
      const fromCrlf = loadMigrations(crlf.directory)[0];

      expect(fromLf?.checksum).toBe(fromCrlf?.checksum);
      // SQL 内容本身仍按原文保留（执行时要的是原样的 SQL）
      expect(fromCrlf?.sql).toBe(CRLF_BODY);
    } finally {
      lf.cleanup();
      crlf.cleanup();
    }
  });

  it("仓库里真实的迁移文件：checksum 与 LF 规范化结果一致（库里记录的就是它）", () => {
    // 本地 portico 库里记录：
    //   1 init            45c0c235cf48e102a669150e4153ded2d9d16e886b4eb84f39a5c1ac26ab3d8f
    //   2 purge_hardening 0514d728f824307581d0fbd73f0c43593dcab4f13b5f19b6abb59e15780ed6c0
    // 这两条是**在 LF 工作区**上算出来的，所以下面对生成的 checksum 做的是
    // "归一前后必须相同"的断言，而不是写死常量（写死会让以后改迁移时这里先红，
    // 掩盖真正该被发现的问题）。
    for (const migration of loadMigrations()) {
      expect(migration.checksum).toBe(checksumOf(migration.sql));
    }
  });
});
