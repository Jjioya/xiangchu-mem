# xiangchu-mem 的 MCP 服务端镜像。
# 零第三方依赖，所以没有 install 层：只把 src/ 和 mcp/ 拷进去。
# 容器内同时跑守护进程（src/daemon.mjs），这样 tools/list 之外的调用也能真的返回东西。
FROM node:24-alpine

WORKDIR /app

COPY package.json ./
COPY src ./src
COPY mcp ./mcp
# 入口脚本留在仓库自己的位置上：它按「脚本所在目录的上一层」认仓库根目录，
# 拷到 /usr/local/bin 会把根目录推到 /usr/local，镜像里就找不到 src/ 了。
COPY docker ./docker

# 数据卷：SQLite 库、unix socket、token 都落在这里
ENV XIANGCHU_MEM_DATA=/data
RUN mkdir -p /data && chown node:node /data && chmod 0755 /app/docker/entrypoint.sh

USER node
VOLUME ["/data"]

ENTRYPOINT ["/app/docker/entrypoint.sh"]
