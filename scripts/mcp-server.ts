/**
 * MCP 服务入口：`pnpm mcp:serve`。
 *
 * 配置全部来自环境变量（PORTICO_GATEWAY_SECRET / PORTICO_ORG_ID / PORTICO_HOST /
 * PORTICO_PORT）。缺密钥或端口非法时以退出码 1 结束——不是带着默认值继续跑。
 *
 * 与 poc-python-final:poc/src/portico_poc/mcp_adapter/server.py 的 main() 对应。
 */
import { main } from "@portico/runtime";
import { createDemoApp } from "@portico/mock-legacy";

const exitCode = await main({ buildApp: (config) => createDemoApp(config) });
process.exitCode = exitCode;
