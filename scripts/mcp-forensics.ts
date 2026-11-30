/**
 * 取证入口：启动 MCP 服务，并把每个请求收到的 `X-Obot-*` 头写一行到 stderr。
 *
 * 对应 `poc-python-final:poc/deploy/entry_with_header_log.py`，只用于 M1 取证
 * （确认 Obot 是否注入了归属头、组名是否与 IdP 一致）。**不记录密钥的值**。
 *
 * 用法与 `pnpm mcp:serve` 完全相同，只是多一层请求头日志：
 *
 *     PORTICO_GATEWAY_SECRET=... PORTICO_PORT=8099 node scripts/mcp-forensics.ts
 *
 * 注意：取证入口同样受 D-33 约束——没有正确的网关密钥时，请求在 HTTP 层就被
 * 401 拒绝了，但这一行 ATTRIBUTION 仍然会打出来（它在更前面），所以正好能看清
 * "客户到底带了什么头"。
 */
import { createDemoApp } from "@portico/mock-legacy";
import {
  PorticoError,
  createMcpHttpServer,
  formatAttributionProbe,
  listen,
  probeAttribution,
  readConfigFromEnv,
  stderrLogger,
} from "@portico/runtime";

function timestamp(): string {
  const now = new Date();
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
}

function main(): number {
  let config;
  try {
    config = readConfigFromEnv(process.env);
  } catch (error) {
    console.error(error instanceof PorticoError ? error.message : String(error));
    return 1;
  }

  const app = createDemoApp(config);
  const server = createMcpHttpServer({ app, logger: stderrLogger });

  // 在传输层的监听器之前插一条：只记录，不改变任何处理流程。
  server.prependListener("request", (req) => {
    const probe = probeAttribution(
      req.rawHeaders,
      config.gatewaySecret,
      req.method ?? "GET",
      req.url ?? "/",
    );
    stderrLogger(formatAttributionProbe(probe, timestamp()));
  });

  void listen(server, config.host, config.port)
    .then(({ host, port }) => {
      stderrLogger(`portico MCP 取证入口已启动：http://${host}:${String(port)}/mcp`);
    })
    .catch((error: unknown) => {
      // EADDRINUSE 之类：打印后以退出码 1 结束，不要静默
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    });

  const shutdown = (): void => {
    server.close(() => {
      process.exitCode = 0;
    });
    server.closeAllConnections();
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);

  return 0;
}

process.exitCode = main();
