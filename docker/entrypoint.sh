#!/bin/sh
# 容器入口：先起守护进程，等到 socket 和 token 都落盘，再把 stdio 交给 MCP 服务端。
# 守护进程的 stdout 必须重定向走：MCP 走 stdio，多一行日志就把 JSON-RPC 流冲坏了。
set -eu

# 仓库挂到哪都能跑：按脚本位置推根目录，别写死 /app
APP_DIR="$(cd "$(dirname "$0")/.." && pwd)"

DATA="${XIANGCHU_MEM_DATA:-/data}"
SOCK="$DATA/memd.sock"
TOKEN="$DATA/memd.token"
DB="$DATA/mem.db"

mkdir -p "$DATA"
rm -f "$SOCK"

node "$APP_DIR/src/daemon.mjs" --db "$DB" --socket "$SOCK" >"$DATA/daemon.log" 2>&1 &
DAEMON_PID=$!

cleanup() { kill "$DAEMON_PID" 2>/dev/null || true; }
trap cleanup INT TERM

i=0
while [ ! -S "$SOCK" ] || [ ! -s "$TOKEN" ]; do
  i=$((i + 1))
  if [ "$i" -gt 150 ]; then
    echo "守护进程没起来，看 $DATA/daemon.log" >&2
    cat "$DATA/daemon.log" >&2 || true
    exit 1
  fi
  sleep 0.1
done

XIANGCHU_MEMD_SOCKET="$SOCK" XIANGCHU_MEMD_TOKEN_FILE="$TOKEN" node "$APP_DIR/mcp/server.mjs"
CODE=$?
cleanup
exit $CODE
