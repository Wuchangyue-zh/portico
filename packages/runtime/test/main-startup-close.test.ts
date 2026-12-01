/**
 * 第 9 轮复核：`main()` 启动失败时也要关掉 `closeExtra`（例如数据库连接池）。
 *
 * 原来只有收到 SIGINT/SIGTERM 时才调用 closeExtra。配置有误、buildApp 抛错或
 * 端口被占用时直接 `return 1`，连接池还开着，进程就一直挂着不退出：
 * 编排系统看不到退出码 1，"配置错误立即失败"等于没做。
 */
import { createServer } from "node:net";
import type { Server } from "node:net";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AdapterRegistry, Auditor, IdentityBridge, LocalGateway, PorticoMcpApp, main } from "../src/index.ts";
import type { Adapter } from "../src/index.ts";

import { makeRegistry } from "./fixtures.ts";

const SECRET = "main-close-secret-123456";

class NoopAdapter implements Adapter {
  readonly ref = "adapter://noop";
  execute(): Promise<Record<string, unknown>> {
    return Promise.resolve({});
  }
}

function makeApp(): PorticoMcpApp {
  const registry = makeRegistry();
  const adapters = new AdapterRegistry();
  adapters.register(new NoopAdapter());
  return new PorticoMcpApp({
    gateway: new LocalGateway(registry, adapters, new Auditor()),
    registry,
    bridge: new IdentityBridge({}, { orgId: "org-demo" }),
    gatewaySecret: SECRET,
  });
}

function counter(): { readonly calls: () => number; readonly closeExtra: () => Promise<void> } {
  let calls = 0;
  return {
    calls: () => calls,
    closeExtra: () => {
      calls += 1;
      return Promise.resolve();
    },
  };
}

/** 占住一个本机端口，让 main() 的 listen 必然失败。 */
function occupyPort(): Promise<{ readonly server: Server; readonly port: number }> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("拿不到端口"));
        return;
      }
      resolve({ server, port: address.port });
    });
  });
}

describe("main() 启动失败时关闭 closeExtra", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("缺密钥：返回 1，并且 closeExtra 被调用一次", async () => {
    const extra = counter();
    const code = await main({ env: {}, buildApp: makeApp, closeExtra: extra.closeExtra });
    expect(code).toBe(1);
    expect(extra.calls()).toBe(1);
  });

  it("buildApp 抛错：返回 1，并且 closeExtra 被调用一次", async () => {
    const extra = counter();
    const code = await main({
      env: { PORTICO_GATEWAY_SECRET: SECRET, PORTICO_HOST: "127.0.0.1", PORTICO_PORT: "18098" },
      buildApp: () => {
        throw new Error("组装失败");
      },
      closeExtra: extra.closeExtra,
    });
    expect(code).toBe(1);
    expect(extra.calls()).toBe(1);
  });

  it("端口被占用：返回 1（不是抛出），并且 closeExtra 被调用一次", async () => {
    const occupied = await occupyPort();
    try {
      const extra = counter();
      const code = await main({
        env: {
          PORTICO_GATEWAY_SECRET: SECRET,
          PORTICO_HOST: "127.0.0.1",
          PORTICO_PORT: String(occupied.port),
        },
        buildApp: makeApp,
        closeExtra: extra.closeExtra,
      });
      expect(code).toBe(1);
      expect(extra.calls()).toBe(1);
    } finally {
      await new Promise<void>((resolve) => {
        occupied.server.close(() => {
          resolve();
        });
      });
    }
  });

  it("closeExtra 自己抛错也不改变结论：仍然返回 1", async () => {
    const code = await main({
      env: {},
      buildApp: makeApp,
      closeExtra: () => Promise.reject(new Error("连接池关闭失败")),
    });
    expect(code).toBe(1);
  });

  it("没有传 closeExtra 时照常返回 1", async () => {
    const code = await main({ env: {}, buildApp: makeApp });
    expect(code).toBe(1);
  });
});
