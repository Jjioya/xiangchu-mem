// xiangchu-memd：单写者守护进程（Unix socket + NDJSON 请求/响应）
// 用法：node src/daemon.mjs --db <db路径> --socket <sock路径> [--diary <日记目录>]
// 每个连接一行一个请求：{"id":1,"method":"status","params":{}}
// 响应：{"id":1,"ok":true,"result":{...}} 或 {"id":1,"ok":false,"error":{"code":"...","detail":"..."}}
import { createServer } from 'node:net';
import { unlinkSync, existsSync, mkdirSync, writeFileSync, chmodSync } from 'node:fs';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { dirname, join } from 'node:path';
import { openDb } from './db.mjs';
import { createMemoryPlugin } from './adapter.mjs';

function arg(name, fallback = null) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

const dbPath = arg('db');
const sockPath = arg('socket');
const diaryDir = arg('diary');
if (!dbPath || !sockPath) {
  console.error('用法：node src/daemon.mjs --db <db路径> --socket <sock路径> [--diary <日记目录>]');
  process.exit(2);
}

// ---- 单写者锁：用 SQLite 排他事务做内核级互斥，不用 PID 文件 ----
// 为什么放弃 PID 文件：容器里 node 往往就是 PID 1，被强停后残留的 "1" 会命中新容器的
// PID 1，永久 ALREADY_RUNNING；反方向两个启动者也可能同时判定"旧锁已死"而各自拿到写权。
// BEGIN EXCLUSIVE 的锁挂在打开的文件上，进程退出（含 kill -9 / 容器被杀）时由内核释放，
// 不需要 unlink，也没有 PID 复用与跨 PID namespace 看不到的问题。
const lockPath = `${dbPath}.lock`;
mkdirSync(dirname(dbPath), { recursive: true });
let lockDb;
try {
  lockDb = new DatabaseSync(lockPath);
  lockDb.exec('PRAGMA busy_timeout = 0');   // 拿不到立刻失败，不排队
  lockDb.exec('BEGIN EXCLUSIVE');
} catch (e) {
  console.error(JSON.stringify({
    ok: false, error: 'ALREADY_RUNNING', lockPath,
    detail: String(e?.message ?? e).slice(0, 120),
  }));
  process.exit(3);
}
let released = false;
const releaseLock = () => {
  if (released) return;          // 幂等：exit 与信号处理器会重复调用
  released = true;
  try { lockDb.exec('ROLLBACK'); } catch { /* 已回滚或已关 */ }
  try { lockDb.close(); } catch { /* 已关 */ }
};
process.on('exit', releaseLock);
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => { releaseLock(); process.exit(0); });
}

const db = openDb(dbPath);

// ---- 本地凭证：socket 权限是门，token 是门闩 ----
// 只靠 socket 可达就等于信任请求体里自报的 ctx.actor，那是把"谁能连上"当成"谁是本人实例"。
// 0800/0600 的 socket 已经挡掉别的 uid；这里再加一层：启动时生成随机 token 写进 0600 文件，
// 每条请求必须带上，不认识的一律 UNAUTHORIZED（不解释、不回显真实 token）。
const tokenFile = arg('token-file') ?? (!sockPath.startsWith('tcp://')
  ? join(dirname(sockPath), 'memd.token')
  : join(dirname(dbPath), 'memd.token'));
// 每次启动重新生成；写进 0600 文件，进程间靠文件传，不靠命令行参数（避免 ps 泄露）
const tokenHex = randomBytes(32).toString('hex');
writeFileSync(tokenFile, tokenHex + '\n', { mode: 0o600 });
try { chmodSync(tokenFile, 0o600); } catch { /* 由 umask 兜底 */ }

function tokenOk(given) {
  if (typeof given !== 'string') return false;
  const a = Buffer.from(given);
  const b = Buffer.from(tokenHex);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}
const initMode = arg('mode');
if (initMode) {
  if (!['off', 'read_only', 'read_write'].includes(initMode)) {
    console.error(JSON.stringify({ ok: false, error: 'BAD_MODE', initMode }));
    process.exit(4);
  }
  db.prepare('UPDATE policy SET mode=? WHERE id=1').run(initMode);
}
const plugin = createMemoryPlugin(db, {
  allowedNamespaces: ['personal'],
  diaryDir,
  diaryActor: arg('actor') ?? 'xiangchu-mem',
});

// 可经 socket 调用的方法白名单（不存在的一律 unknown_method）
const handlers = {
  status: () => plugin.status(),
  buildPrefix: (ctx) => plugin.buildPrefix(ctx),
  recall: (ctx, p) => plugin.recall(ctx, p),
  ackContext: (ctx, p) => plugin.ackContext(ctx, p),
  onMessage: (ctx, p) => plugin.onMessage(ctx, p),
  onWake: (ctx, p) => plugin.onWake(ctx, p),
  'tools.archive_search': (ctx, p) => plugin.tools.archive_search(ctx, p),
  'tools.drawer_open': (ctx, p) => plugin.tools.drawer_open(ctx, p),
  'tools.drawer_flash': (ctx, p) => plugin.tools.drawer_flash(ctx, p),
  'tools.memory_save': (ctx, p) => plugin.tools.memory_save(ctx, p),
  'tools.session_list': (ctx, p) => plugin.tools.session_list(ctx, p),
  'tools.transcript': (ctx, p) => plugin.tools.transcript(ctx, p),
  'tools.export_session': (ctx, p) => plugin.tools.export_session(ctx, p),
  'tools.diary_plan': (ctx, p) => plugin.tools.diary_plan(ctx, p),
  'tools.diary_approve': (ctx, p) => plugin.tools.diary_approve(ctx, p),
  'tools.diary_search': (ctx, p) => plugin.tools.diary_search(ctx, p),
};

if (existsSync(sockPath) && !sockPath.startsWith('tcp://')) { try { unlinkSync(sockPath); } catch { /* 忽略 */ } }

const isTcp = sockPath.startsWith('tcp://');
const listenArg = isTcp ? Number(sockPath.slice(6).split(':').pop()) : sockPath;
// 注意 `listen(port, opts, cb)` 这种重载会把 host 忽略掉并绑到 ::（所有网卡）；
// 必须传单个 options 对象，才能真的只监听回环。
const listenOpts = isTcp ? { port: listenArg, host: '127.0.0.1', exclusive: true } : { path: sockPath };
const listenCall = isTcp ? listenOpts : sockPath;

const server = createServer((sock) => {
  sock.setEncoding('utf8');
  let buf = '';
  sock.on('data', async (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      let req;
      try { req = JSON.parse(line); } catch { sock.write(JSON.stringify({ id: null, ok: false, error: { code: 'BAD_JSON' } }) + '\n'); continue; }
      const { id, method, params = {}, ctx = {}, auth } = req;
      if (!tokenOk(auth)) {
        sock.write(JSON.stringify({ id, ok: false, error: { code: 'UNAUTHORIZED' } }) + '\n');
        continue;
      }
      const fn = Object.prototype.hasOwnProperty.call(handlers, method) ? handlers[method] : null;
      if (!fn) { sock.write(JSON.stringify({ id, ok: false, error: { code: 'UNKNOWN_METHOD', detail: method } }) + '\n'); continue; }
      try {
        const result = await fn(ctx, params);
        sock.write(JSON.stringify({ id, ok: true, result }) + '\n');
      } catch (e) {
        sock.write(JSON.stringify({ id, ok: false, error: { code: e.code ?? 'ERROR', detail: e.detail ?? e.message } }) + '\n');
      }
    }
  });
  sock.on('error', () => { /* 客户端断开 */ });
});

server.listen(listenCall, () => {
  const addr = server.address();
  const bound = typeof addr === 'string' ? addr : `${addr?.address}:${addr?.port}`;
  // 断言真的绑在回环上：TCP 模式下绑到 :: 或 0.0.0.0 就等于把一个无认证接口开到局域网
  if (isTcp && (!addr || addr.address !== '127.0.0.1')) {
    console.error(JSON.stringify({ ok: false, error: 'BIND_NOT_LOOPBACK', bound }));
    process.exit(5);
  }
  // unix socket 默认按 umask 出 755，别让别的 uid 连上来试 token；
  // 收紧失败就退出（fail closed），不能"以为收了其实没收"。
  if (!isTcp) {
    try { chmodSync(sockPath, 0o600); } catch (e) {
      console.error(JSON.stringify({ ok: false, error: 'SOCKET_CHMOD_FAILED', detail: String(e?.message ?? e) }));
      process.exit(6);
    }
  }
  console.log(JSON.stringify({
    ok: true, pid: process.pid, socket: sockPath, bound, db: dbPath,
    auth: 'token-required', token_file: tokenFile,
    diary: diaryDir ?? null, mode: plugin.status().mode,
  }));
});
