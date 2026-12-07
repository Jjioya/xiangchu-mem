# xiangchu-mem 的 MCP 服务端镜像。
# 零第三方依赖，所以没有 install 层：只把 src/ 和 mcp/ 拷进去。
# 容器内同时跑守护进程（src/daemon.mjs），这样 tools/list 之外的调用也能真的返回东西。
FROM node:24-alpine

WORKDIR /app

COPY package.json ./
COPY src ./src
COPY mcp ./mcp
COPY docker/entrypoint.sh /usr/local/bin/entrypoint.sh

# 数据卷：SQLite 库、unix socket、token 都落在这里
ENV XIANGCHU_MEM_DATA=/data
RUN mkdir -p /data && chown node:node /data && chmod 0755 /usr/local/bin/entrypoint.sh

USER node
VOLUME ["/data"]

ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
