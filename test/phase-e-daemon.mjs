// 阶段 E：守护进程自检（E01–E05）
// 用本地 TCP 回环代替 unix socket（Windows 上 Node 不支持 AF_UNIX），逻辑一致。
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { connect } from 'node:net';
import { EXPECTED } from '../src/db.mjs';

let pass = 0; const fails = [];
let TOKEN = null;   // 每条请求都要带本地凭证；daemon 启动时写进 token 文件

function ok(id, name, cond, extra) {
  if (cond) { pass++; console.log(`  ✓ ${id} ${name}`); }
  else { fails.push(`${id} ${name}${extra ? ' — ' + JSON.stringify(extra) : ''}`); console.log(`  ✗ ${id} ${name}`, extra ?? ''); }
}
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
let tokSeq = 0;
const boundPort = (boot) => Number(String(boot?.bound ?? '').split(':').pop());

function call(method, params = {}, ctx = {}, port, auth = TOKEN) {
  return new Promise((resolve, reject) => {
    const s = connect(port, '127.0.0.1');
    let buf = '';
    s.setEncoding('utf8');
    s.on('connect', () => s.write(JSON.stringify({ id: 1, method, auth, params, ctx }) + '\n'));
    s.on('data', (c) => { buf += c; const i = buf.indexOf('\n'); if (i >= 0) { resolve(JSON.parse(buf.slice(0, i))); s.end(); } });
    s.on('error', reject);
  });
}

function startDaemon(args, tokenFile = join(tmpdir(), `zx-tok-${process.pid}-${++tokSeq}`)) {
  const p = spawn(process.execPath, [join(ROOT, 'src', 'daemon.mjs'), ...args, '--token-file', tokenFile], { stdio: ['ignore', 'pipe', 'pipe'] });
  const ready = new Promise((resolve, reject) => {
    let out = '';
    p.stdout.on('data', (c) => {
      out += c;
      if (out.includes('\n')) {
        try { TOKEN = readFileSync(tokenFile, 'utf8').trim(); } catch { /* 见断言 */ }
        resolve(JSON.parse(out.split('\n')[0]));
      }
    });
    p.stderr.on('data', (c) => { out += c; });
    p.on('exit', (code) => reject(new Error(`daemon exited ${code}: ${out}`)));
    setTimeout(() => reject(new Error('daemon 启动超时')), 15000);
  });
  return { p, ready, tokenFile };
}

console.log('[E] 守护进程');
{
  const dir = mkdtempSync(join(tmpdir(), 'zx-e-'));
  const dbPath = join(dir, 'data', 'xiangchu-mem.db');
  const diary = join(dir, 'diary');
  mkdirSync(diary, { recursive: true });
  writeFileSync(join(diary, '2026-11.md'), '# 日记\n他说今天下雨。\n');

  const { p, ready } = startDaemon(['--db', dbPath, '--socket', 'tcp://127.0.0.1:0', '--diary', diary, '--mode', 'read_only']);
  const boot = await ready;
  const port = boundPort(boot);

  ok('E01', '守护进程起来后进入 read_only，并在启动输出里说明 socket/库/日记目录',
    boot.ok === true && boot.mode === 'read_only' && boot.db === dbPath && boot.diary === diary && port > 0,
    boot);

  const st = await call('status', {}, {}, port);
  ok('E02', `status() 经 socket 可读，mode=read_only、patch=${EXPECTED.patch}、verify=true`,
    st.ok && st.result.mode === 'read_only' && st.result.schema_patch === EXPECTED.patch && st.result.verify === true,
    st.result);

  const denied = await call('tools.diary_search', { q: '下雨', confirm: true }, { actor: 'operator', role: 'admin' }, port);
  const hers = await call('tools.diary_search', { q: '下雨', confirm: true }, { actor: 'xiangchu-mem', role: 'chat' }, port);
  ok('E03', '日记检索只有本人实例能过；管理员经 socket 调也是 FORBIDDEN',
    denied.ok === false && denied.error.code === 'FORBIDDEN'
    && hers.ok === true && hers.result.hits.length === 1,
    { denied: denied.error?.code, hits: hers.result?.hits?.length });

  const blocked = await call('onMessage', { source_message_id: 'x', session_id: 's', ts: 1_700_000_000_000, role: 'user', body: '只读测试' }, { role: 'admin' }, port);
  ok('E04', 'read_only 下 onMessage 不写库（skipped=READ_ONLY）',
    blocked.ok === true && blocked.result.skipped === 'READ_ONLY', blocked.result);

  // 本地凭证：socket 可达 ≠ 可信；请求体自报 ctx.actor 不再够用
  const noAuth = await call('status', {}, {}, port, null);
  ok('E09', '不带本地凭证的请求一律 UNAUTHORIZED（不能靠自报 actor 冒充本人实例）',
    noAuth.ok === false && noAuth.error.code === 'UNAUTHORIZED', noAuth.error);

  const badAuth = await call('status', {}, {}, port, 'x'.repeat(64));
  ok('E10', '错误凭证被拒，且响应不回显真 token',
    badAuth.ok === false && badAuth.error.code === 'UNAUTHORIZED'
    && TOKEN && !JSON.stringify(badAuth).includes(TOKEN), badAuth.error);

  // 第二个进程抢同一个库：必须拒绝，而不是两个进程都开
  let second = null;
  try {
    const s2 = startDaemon(['--db', dbPath, '--socket', 'tcp://127.0.0.1:0']);
    await s2.ready;
    second = 'started';
    s2.p.kill();
  } catch (e) { second = String(e.message); }
  ok('E05', '同一库第二个守护进程直接退出（单写者锁生效）',
    second !== 'started' && /ALREADY_RUNNING|exited 3/.test(second), { second: second.slice(0, 120) });

  p.kill();
}

// ---------------- E06：被 kill -9 之后新进程能接管 ----------------
console.log('\n[E] 强停接管');
{
  const dir = mkdtempSync(join(tmpdir(), 'zx-e2-'));
  const dbPath = join(dir, 'data', 'xiangchu-mem.db');

  const a = startDaemon(['--db', dbPath, '--socket', 'tcp://127.0.0.1:0', '--mode', 'read_only']);
  await a.ready;
  a.p.kill('SIGKILL');                                  // 真强杀：跑不到 exit 处理器
  await new Promise((r) => setTimeout(r, 500));

  const b = startDaemon(['--db', dbPath, '--socket', 'tcp://127.0.0.1:0', '--mode', 'read_only']);
  let boot = null; let err = null;
  try { boot = await b.ready; } catch (e) { err = e; }
  ok('E06', 'kill -9 之后新进程能接管（锁由内核随进程释放，不靠 PID 判断）',
    boot?.ok === true, { boot: boot?.ok, err: err?.message?.slice(0, 120) });
  b.p.kill();
}

// ---------------- E07：并发抢占只允许一个 ----------------
console.log('\n[E] 并发抢占');
{
  const dir = mkdtempSync(join(tmpdir(), 'zx-e3-'));
  const dbPath = join(dir, 'data', 'xiangchu-mem.db');
  const N = 5;
  const procs = [];
  const tries = Array.from({ length: N }, () => {
    const s = startDaemon(['--db', dbPath, '--socket', 'tcp://127.0.0.1:0', '--mode', 'read_only']);
    procs.push(s.p);
    return s.ready;
  });
  const results = await Promise.allSettled(tries);
  const winners = results.filter((r) => r.status === 'fulfilled').length;
  ok('E07', `${N} 个进程同时抢同一库：恰好 1 个拿到写权限（不允许双活）`,
    winners === 1, {
      winners,
      r: results.map((r) => (r.status === 'fulfilled' ? 'ok' : String(r.reason?.message).slice(0, 40))),
    });
  for (const p of procs) p.kill();
}

// ---------------- E08：TCP 只绑回环 ----------------
console.log('\n[E] TCP 绑定地址');
{
  const dir = mkdtempSync(join(tmpdir(), 'zx-e4-'));
  const dbPath = join(dir, 'data', 'xiangchu-mem.db');
  const { p, ready } = startDaemon(['--db', dbPath, '--socket', 'tcp://127.0.0.1:0', '--mode', 'read_only']);
  let boot = null;
  try { boot = await ready; } catch { /* 见断言 */ }
  const port = boundPort(boot);
  ok('E08', 'TCP 模式实际绑在 127.0.0.1，而不是 :: / 0.0.0.0（否则无认证接口暴露到局域网）',
    Number.isInteger(port) && port > 0 && boot?.bound === `127.0.0.1:${port}`, { bound: boot?.bound });
  p.kill();
}

console.log(`\n===== 阶段 E 守护进程：${pass} 通过 / ${fails.length} 失败 =====`);
if (fails.length) { for (const f of fails) console.log('  FAIL ' + f); process.exit(1); }
