// 阶段 M：MCP 展示层不把内部可刷数值交给模型（M01–M04）
// 只测 MCP 展示层；内核 API（adapter/flash/store）的返回结构不受影响。
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { openDb } from '../src/db.mjs';
import { saveMemory } from '../src/store.mjs';

let pass = 0; const fails = [];
function ok(id, name, cond, extra) {
  if (cond) { pass++; console.log(`  ✓ ${id} ${name}`); }
  else { fails.push(`${id} ${name}${extra ? ' — ' + JSON.stringify(extra) : ''}`); console.log(`  ✗ ${id} ${name}`, extra ?? ''); }
}

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const INTERNAL = ['weight', 'salience', 'score', 'considered_streak'];

function startDaemon(args, tokenFile) {
  const p = spawn(process.execPath, [join(ROOT, 'src', 'daemon.mjs'), ...args, '--token-file', tokenFile], { stdio: ['ignore', 'pipe', 'pipe'] });
  const ready = new Promise((resolve, reject) => {
    let out = '';
    p.stdout.on('data', (c) => {
      out += c;
      if (out.includes('\n')) resolve(JSON.parse(out.split('\n')[0]));
    });
    p.stderr.on('data', (c) => { out += c; });
    p.on('exit', (code) => reject(new Error(`daemon exited ${code}: ${out}`)));
    setTimeout(() => reject(new Error('daemon 启动超时')), 15000);
  });
  return { p, ready };
}

// 一批 NDJSON 请求灌进去，收回全部响应；进程读尽 stdin 后自然退出
async function mcpRound(env, requests) {
  const p = spawn(process.execPath, [join(ROOT, 'mcp', 'server.mjs')], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...env } });
  p.stdin.end(requests.map((r) => JSON.stringify(r)).join('\n') + '\n');
  let out = '';
  p.stdout.setEncoding('utf8');
  p.stdout.on('data', (c) => { out += c; });
  p.stderr.resume();
  await once(p, 'close');
  return out.split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

const init = { jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {} } };
const callTool = (id, name, args) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
const payload = (res) => JSON.parse(res.result.content[0].text);

// 用本地 TCP 回环代替 unix socket（Windows 上 Node 不支持 AF_UNIX），两端都认 tcp://
console.log('[M] MCP 展示层');
{
  const dir = mkdtempSync(join(tmpdir(), 'zx-m-'));
  const dbPath = join(dir, 'mem.db');
  const tokenFile = join(dir, 'memd.token');

  const db = openDb(dbPath);
  const ctx = { role: 'admin', grantedFields: ['kind', 'tier', 'body', 'salience', 'emotion_tags', 'privacy', 'evidence'], secondConfirmed: true };
  for (const body of ['他提过膝盖上那块疤', '答应他下周把照片整理好']) {
    saveMemory(db, { owner_id: 'owner', namespace: 'personal', persona: 'default', kind: 'event', body, salience: 0.7, evidence: 'heard' }, ctx);
  }
  db.close();

  const { p, ready } = startDaemon(['--db', dbPath, '--socket', 'tcp://127.0.0.1:0'], tokenFile);
  const boot = await ready;
  const port = Number(String(boot?.bound ?? '').split(':').pop());
  const env = { XIANGCHU_MEMD_SOCKET: `tcp://127.0.0.1:${port}`, XIANGCHU_MEMD_TOKEN_FILE: tokenFile };

  const first = await mcpRound(env, [init, callTool(1, 'memory_drawer', { limit: 2 }), callTool(2, 'memory_recall', { q: '膝盖' })]);
  const drawer = payload(first.find((m) => m.id === 1));
  const recall = payload(first.find((m) => m.id === 2));

  const leaked = (obj) => INTERNAL.filter((k) => JSON.stringify(obj ?? {}).includes(`"${k}"`));
  ok('M01', 'memory_drawer 不下发 weight/salience', leaked(drawer).length === 0, leaked(drawer));
  ok('M02', 'memory_recall 不下发 score', leaked(recall).length === 0, leaked(recall));
  ok('M03', '过滤后正文与 exposure_id 仍在', drawer.items.length > 0
    && typeof drawer.items[0].body === 'string' && typeof drawer.items[0].exposure_id === 'string');

  const eid = drawer.items[0].exposure_id;
  const second = await mcpRound(env, [init, callTool(1, 'memory_flash', { exposure_id: eid, outcome: 'considered' })]);
  const flash = payload(second.find((m) => m.id === 1));
  ok('M04', 'memory_flash 不下发 salience/considered_streak', leaked(flash).length === 0, leaked(flash));

  p.kill();
  await once(p, 'exit').catch(() => {});
}

console.log(fails.length ? `\n结果：${pass} 通过 · ${fails.length} 失败` : `\n结果：${pass} 通过 · 0 失败`);
for (const f of fails) console.log('  ✗ ' + f);
process.exit(fails.length ? 1 : 0);
