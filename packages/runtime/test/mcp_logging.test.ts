/**
 * 日志的输出位置与容错。
 *
 * 两件事：
 *   1. 默认 logger 必须写 **stderr**。现在只有 HTTP 传输，写 stdout 看不出问题；
 *      一旦加 stdio 传输，stdout 就是协议通道，任何非 JSON-RPC 的字节都会破坏协议。
 *      现在就把它挪到 stderr，比以后回溯便宜。
 *   2. 注入的 logger 抛错不能影响请求——这一条在 mcp_http 里有端到端用例，
 *      这里再补一个单元级的，覆盖 logMcpEvent 本身。
 */
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import type { Server } from "node:net";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { logMcpEvent, stderrLogger } from "../src/index.ts";
import { REPO_ROOT } from "./fixtures.ts";

describe("默认 logger", () => {
  it("stderrLogger 写 console.error，不写 console.log", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);

    try {
      stderrLogger('{"event":"test","reason":"r","trace":"t","path":"/mcp"}');

      expect(errorSpy).toHaveBeenCalledTimes(1);
      // 传进去的就是那一行 JSON，不额外加前缀
      expect(String(errorSpy.mock.calls[0]?.[0])).toContain('"event":"test"');
      expect(logSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
      logSpy.mockRestore();
    }
  });

  it("启动服务时启动提示也走 stderr，stdout 保持干净", async () => {
    // 子进程验证：证明"stdio 传输时 stdout 可用"这件事不是靠约定，
    // 而是当前实现的事实。用随机空闲端口，避免撞上开发机上的 8099。
    const port = await freePort();
    const scriptPath = join(REPO_ROOT, "scripts", "mcp-server.ts");

    const child = spawn(process.execPath, [scriptPath], {
      env: {
        ...process.env,
        PORTICO_GATEWAY_SECRET: "stderr-test-secret-123456",
        PORTICO_HOST: "127.0.0.1",
        PORTICO_PORT: String(port),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });

    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`服务 10 秒内没打印启动行；stderr=${stderr}`));
        }, 10_000);

        child.stderr.on("data", (chunk: Buffer) => {
          stderr += chunk.toString("utf8");
          if (stderr.includes("portico MCP 服务已启动")) {
            clearTimeout(timer);
            resolve();
          }
        });
        child.once("exit", (code) => {
          clearTimeout(timer);
          reject(new Error(`服务提前退出（退出码 ${String(code)}）：${stderr}`));
        });
      });

      expect(stderr).toContain("portico MCP 服务已启动");
      // 关键断言：stdout 上一个字节都没有
      expect(stdout).toBe("");
    } finally {
      child.kill("SIGKILL");
    }
  }, 20_000);
});

describe("logMcpEvent 的容错", () => {
  it("logger 抛错时 logMcpEvent 不向外抛", () => {
    // 不吞掉的话，异常会顺着 handleRequest → 外层 .catch 走，
    // 把一次成功的请求变成 500，还会让外层 .catch 里的日志调用再抛一次。
    expect(() => {
      logMcpEvent(
        (): void => {
          throw new Error("logger 坏了");
        },
        { event: "test", reason: "r", trace: "t", path: "/mcp" },
      );
    }).not.toThrow();
  });

  it("logger 正常时照常收到一行 JSON", () => {
    const lines: string[] = [];

    logMcpEvent((line: string): void => void lines.push(line), {
      event: "test",
      reason: "r",
      trace: "t",
      path: "/mcp",
    });

    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? "{}")).toEqual({
      event: "test",
      reason: "r",
      trace: "t",
      path: "/mcp",
    });
  });
});

/** 找一个当前空闲的端口：监听 0 让系统分配，读出来立刻关掉。 */
async function freePort(): Promise<number> {
  const server = await new Promise<Server>((resolve, reject) => {
    const candidate = createServer();
    candidate.once("error", reject);
    candidate.listen(0, "127.0.0.1", () => {
      resolve(candidate);
    });
  });

  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  await new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
  });
  return port;
}
