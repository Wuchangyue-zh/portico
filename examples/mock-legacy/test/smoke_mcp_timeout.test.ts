/**
 * `scripts/smoke-mcp.ts` 的整体超时。
 *
 * smoke 里的每一步都依赖 SDK 的请求超时（每个请求 60s），没有整体上限：
 * 一个卡住的调用会让 CI 一直等到 job 的 timeout-minutes 才失败，期间看不到
 * 任何"哪一步卡住了"的信息。这里验证整体超时确实生效、确实打印"smoke 超时"、
 * 确实以退出码 1 结束，并且服务被关闭（进程能自己退出，不是靠 kill）。
 */
import { spawn } from "node:child_process";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { REPO_ROOT } from "./fixtures.ts";

interface RunResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}

function runSmoke(env: Record<string, string>, timeoutMs = 30_000): Promise<RunResult> {
  const scriptPath = join(REPO_ROOT, "scripts", "smoke-mcp.ts");

  return new Promise<RunResult>((resolve, reject) => {
    // 这两条测的是内存模式下的超时机制。父进程的环境里可能带着数据库连接串
    // （本地加载了 .env，或 CI 的某些步骤），不剥掉的话子进程会改走 PG 模式，
    // 连远端库、跑迁移，测的就不是同一件事了，耗时也不可控。
    const childEnv: Record<string, string | undefined> = {
      ...process.env,
      ...env,
      PORTICO_HOST: "127.0.0.1",
    };
    delete childEnv["PORTICO_DATABASE_URL"];
    delete childEnv["PORTICO_SMOKE_DB"];
    const child = spawn(process.execPath, [scriptPath], {
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;

    const timer = setTimeout(() => {
      if (settled) {
        return;
      }
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.once("error", (error) => {
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    });
  });
}

describe("smoke-mcp 的整体超时", () => {
  it("超时后打印「smoke 超时」并以退出码 1 结束", async () => {
    // 把整体时限压到 1ms：第一步的请求一定来不及完成
    const result = await runSmoke({ PORTICO_SMOKE_TIMEOUT_MS: "1" });

    expect(result.timedOut, "子进程没有在 30 秒内自己退出（超时路径可能没关服务）").toBe(false);
    expect(result.code).toBe(1);
    expect(`${result.stdout}${result.stderr}`).toContain("smoke 超时");
    // 子进程自己的上限是 30 秒，vitest 的单条上限必须比它长，否则先被 vitest 判超时
  }, 40_000);

  it("正常时限下仍然全部通过（超时机制不影响正常路径）", async () => {
    const result = await runSmoke({ PORTICO_SMOKE_TIMEOUT_MS: "120000" }, 120_000);

    expect(result.timedOut).toBe(false);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("全部通过");
    // 正常路径不该出现超时提示
    expect(`${result.stdout}${result.stderr}`).not.toContain("smoke 超时");
  }, 130_000);
});
