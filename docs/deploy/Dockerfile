# Portico 的容器镜像（Node 24）
#
# 由 poc/deploy/Dockerfile 迁移而来：原来的 Python 3.11 + uvicorn 镜像已随 poc/ 删除，
# 这里改成直接跑 TypeScript 源码（由 Node 原生类型擦除运行，不需要构建步骤）。
#
# 构建（在仓库根目录）：
#   docker build -f docs/deploy/Dockerfile -t portico:dev .
#
# 运行：
#   docker run --rm -p 127.0.0.1:8099:8099 -e PORTICO_GATEWAY_SECRET=... portico:dev
#
# 同一个镜像也能跑机器人与 Console（第 10 轮复核 R10-10），换启动命令即可：
#   docker run ... -p 127.0.0.1:8100:8100 -e PORTICO_BOT_HOST=0.0.0.0 ... portico:dev node scripts/im-bot.ts
#   docker run ... -p 127.0.0.1:8200:8200 -e PORTICO_CONSOLE_HOST=0.0.0.0 ... portico:dev node packages/console/src/main.ts
# 环境变量见 .env.example；镜像不带 .env，全部用 -e 或 --env-file 传入。
#
# 注意：容器里必须监听 0.0.0.0，所以端口映射要显式绑到 127.0.0.1——
# 这个端点没有 TLS，不该出现在宿主机的公网接口上。

FROM node:24.18.0-bookworm-slim

# pnpm 版本与 package.json 的 packageManager 字段保持一致
RUN corepack enable && corepack prepare pnpm@10.28.0 --activate

WORKDIR /app

# 先只拷清单，让依赖层可缓存（scripts/ 不是 workspace 包，只是一组 .ts 文件，
# 由根目录的 tsconfig 检查，所以这里不需要它的清单）
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
# 工作区里每个包的清单都要在 install 之前就位，否则 pnpm 不会为它建 node_modules，
# 运行时按包名解析依赖会直接 ERR_MODULE_NOT_FOUND（store-postgres 的 pg 就是这样漏掉的）。
COPY packages/contract/package.json packages/contract/
COPY packages/runtime/package.json packages/runtime/
COPY packages/store-postgres/package.json packages/store-postgres/
COPY examples/mock-legacy/package.json examples/mock-legacy/
COPY packages/im-bot/package.json packages/im-bot/
COPY packages/console/package.json packages/console/
COPY packages/adapter-kf/package.json packages/adapter-kf/

RUN pnpm install --frozen-lockfile --prod=false

# 源码。capability.schema.json 是按"仓库根/specs"的相对路径读的，
# 所以 specs/ 必须与 packages/ 保持同样的相对布局。
COPY specs ./specs
COPY packages ./packages
COPY examples ./examples
COPY scripts ./scripts

ENV NODE_ENV=production \
    PORTICO_HOST=0.0.0.0 \
    PORTICO_PORT=8099

# 非 root 运行
RUN useradd --system --uid 10001 portico \
 && chown -R portico:portico /app
USER portico

EXPOSE 8099

# 健康检查不需要网关密钥：/mcp 之外的路径会返回 404，能连上就说明进程活着
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8099/healthz').then(r=>process.exit(r.status===404?0:1)).catch(()=>process.exit(1))"

CMD ["node", "scripts/mcp-server.ts"]
