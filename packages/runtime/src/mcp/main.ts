/**
 * MCP 服务的启动入口。
 *
 * 与端口、密钥、地址相关的校验都在这里收口：缺密钥、密钥过短、端口非法
 * 一律以退出码 1 结束，**不是**带着默认值继续跑。默认放行比启动失败危险得多。
 */
import type { Server } from "node:http";

import { PorticoError } from "../errors.ts";
import type { Logger } from "./http.ts";
import { createMcpHttpServer, listen, stderrLogger } from "./http.ts";
import type { McpServerConfig, PorticoMcpApp } from "./server.ts";
import { readConfigFromEnv } from "./server.ts";

export interface RunningMcpServer {
  readonly server: Server;
  readonly host: string;
  readonly port: number;
  readonly url: string;
  close(): Promise<void>;
}

/**
 * 启动服务并等它真的开始监听。
 *
 * `port` 传 0 时由系统分配（测试与 smoke 用），返回值里带真实端口。
 */
export async function startMcpServer(options: {
  readonly app: PorticoMcpApp;
  readonly config: McpServerConfig;
  readonly port?: number;
  /** 结构化日志（一行一个 JSON）。缺省不输出。 */
  readonly logger?: Logger;
}): Promise<RunningMcpServer> {
  const server = createMcpHttpServer({
    app: options.app,
    ...(options.logger === undefined ? {} : { logger: options.logger }),
  });
  const { host, port } = await listen(server, options.config.host, options.port ?? options.config.port);

  return {
    server,
    host,
    port,
    url: `http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${String(port)}/mcp`,
    close: async (): Promise<void> => {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) {
            reject(error);
            return;
          }
          resolve();
        });
        // 关闭所有 keep-alive 连接，否则 close 会一直等下去
        server.closeAllConnections();
      });
    },
  };
}

export interface MainOptions {
  /** 由调用方注入（runtime 不依赖 mock 适配器）。 */
  readonly buildApp: (config: McpServerConfig) => PorticoMcpApp;
  /** 便于测试注入；默认读 process.env。 */
  readonly env?: Record<string, string | undefined>;
  readonly log?: (message: string) => void;
  /** 覆盖端口（0 表示随机）。 */
  readonly port?: number;
  /**
   * 进程退出前要额外关掉的东西（例如数据库连接池）。
   * 服务本身会先关，再调这个。
   */
  readonly closeExtra?: () => Promise<void>;
}

/**
 * 进程入口。返回退出码：0 表示正常启动并已关闭，1 表示配置有误。
 *
 * 对应 Python 的 main() + SystemExit：缺密钥时不是"先跑起来再说"，
 * 而是立刻退出——否则任何人都能伪造身份头。
 */
export async function main(options: MainOptions): Promise<number> {
  const env = options.env ?? process.env;
  // 默认写 stderr：stdout 留给将来的 stdio 传输（那是协议通道）。
  const log = options.log ?? stderrLogger;

  // 第 9 轮复核：启动失败的每条早退路径都要关掉 closeExtra。
  // 原来只在收到信号时才关，配置有误时直接 return 1——数据库连接池还开着，
  // 进程就一直挂着不退出，编排系统看不到退出码 1，"配置错误立即失败"落了空。
  const failStartup = async (message: string): Promise<number> => {
    console.error(message);
    try {
      await options.closeExtra?.();
    } catch {
      // 关闭失败不改变结论：这次启动本来就失败了
    }
    return 1;
  };

  let config: McpServerConfig;
  try {
    config = readConfigFromEnv(env);
  } catch (error) {
    return failStartup(error instanceof PorticoError ? error.message : String(error));
  }

  let app: PorticoMcpApp;
  try {
    app = options.buildApp(config);
  } catch (error) {
    return failStartup(error instanceof Error ? error.message : String(error));
  }

  let running: RunningMcpServer;
  try {
    running = await startMcpServer({
      app,
      config,
      logger: log,
      ...(options.port === undefined ? {} : { port: options.port }),
    });
  } catch (error) {
    // 例如端口被占用（EADDRINUSE）
    return failStartup(`MCP 服务启动失败：${error instanceof Error ? error.message : String(error)}`);
  }
  log(`portico MCP 服务已启动：${running.url}（org=${app.orgId}）`);

  // 收到信号后优雅关闭。Linux 上两个信号都可用；Windows 上只有 SIGINT 会送到，
  // SIGTERM 挂上去也无害（Node 在 Windows 上不会收到它）。
  const shutdown = (): void => {
    void running
      .close()
      .then(() => options.closeExtra?.())
      .then(
        () => {
          process.exitCode = 0;
        },
        () => {
          process.exitCode = 1;
        },
      );
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);

  return 0;
}
