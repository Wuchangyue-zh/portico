/**
 * PG 模式的 smoke：`pnpm smoke:mcp:pg`。
 *
 * 单独一个入口只为一件事：把 `PORTICO_SMOKE_DB=1` 设上再转去 smoke-mcp.ts。
 * npm/pnpm 脚本里写 `FOO=1 cmd` 在 Windows 的 cmd 下不成立，而本仓库要求在
 * Windows 与 Linux 上都能跑，所以用 Node 设环境变量再 import。
 */
process.env["PORTICO_SMOKE_DB"] = "1";

await import("./smoke-mcp.ts");
