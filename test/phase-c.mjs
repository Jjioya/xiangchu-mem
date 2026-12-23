// 阶段 C：本地宿主调用桩（X01–X08）
// 模拟宿主的调用序列：recall → 回合 → 入库 → 唤醒 → 工具面。纯本地隔离验证。
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, setConfig } from '../src/db.mjs';
import { saveMemory } from '../src/store.mjs';
import { createMemoryPlugin, tableSnapshot } from '../src/adapter.mjs';

let pass = 0; const fails = [];
function ok(id, name, cond, extra) {
  if (cond) { pass++; console.log(`  ✓ ${id} ${name}`); }
  else { fails.push(`${id} ${name}${extra ? ' — ' + JSON.stringify(extra) : ''}`); fails.length; console.log(`  ✗ ${id} ${name}`, extra ?? ''); }
}
const ctx = { role: 'admin', allowedNamespaces: ['personal', 'chat'], channel: 'web', grantedFields: ['kind','body','tier','salience','emotion_tags','evidence'] };
function throws(fn) { try { fn(); return null; } catch (e) { return e; } }

function seedMems(db) {
  saveMemory(db, { kind: 'boundary', tier: 'core', body: '不许用「我陪不了你过日子」这类话把人推开', salience: 0.9, evidence: 'heard' }, ctx, 1_700_000_000_000);
  saveMemory(db, { kind: 'profile', tier: 'core', body: '她习惯把难过说成「有点困」', salience: 0.8, evidence: 'heard' }, ctx, 1_700_000_000_000);
  saveMemory(db, { kind: 'event', body: '十一岁骑车摔了，膝盖上有块疤', salience: 0.9, evidence: 'heard' }, ctx, 1_700_000_000_000);
  saveMemory(db, { kind: 'event', body: '那天他说牙疼', salience: 0.6, evidence: 'heard' }, ctx, 1_700_000_000_000);
}

// ---------------- X01：off 模式零读写 ----------------
console.log('[C] 关闭态');
{
  const db = openDb(':memory:');
  seedMems(db);
  const p = createMemoryPlugin(db, { allowedNamespaces: ['personal', 'chat'] });
  const before = tableSnapshot(db);
  db.prepare("UPDATE policy SET mode='off' WHERE id=1").run();

  const w = p.onMessage(ctx, { source_message_id: 'x1', session_id: 'sX', ts: 1_700_000_000_000, role: 'user', body: '这条不该进库' });
  const r = p.recall(ctx, { q: '牙疼' });
  const aErr = throws(() => p.tools.archive_search(ctx, { q: '牙疼' }));
  const tErr = throws(() => p.tools.transcript(ctx, { session_id: 'sX' }));
  const dErr = throws(() => p.tools.drawer_open(ctx, { limit: 1 }));
  const pErr = throws(() => p.buildPrefix(ctx));
  const after = tableSnapshot(db);
  ok('X01', 'off：onMessage/recall 停摆，archive/transcript/drawer/prefix 一律拒绝，库内零变化',
    w.skipped === 'MODE_OFF' && r.disabled === true
    && aErr?.code === 'MODE_OFF' && tErr?.code === 'MODE_OFF' && dErr?.code === 'MODE_OFF' && pErr?.code === 'MODE_OFF'
    && JSON.stringify(before) === JSON.stringify(after),
    { w: w.skipped, r: r.disabled, a: aErr?.code, t: tErr?.code, d: dErr?.code, p: pErr?.code, changed: JSON.stringify(before) !== JSON.stringify(after) });
  db.close();
}

// ---------------- X02/X03：只读不改计数，读写才记账 ----------------
console.log('\n[C] 只读与记账');
{
  const db = openDb(':memory:');
  seedMems(db);
  const p = createMemoryPlugin(db, { allowedNamespaces: ['personal', 'chat'] });
  const idRow = db.prepare("SELECT id FROM mem WHERE body LIKE '%牙疼%'").get();
  const before = db.prepare('SELECT last_recalled, recall_count FROM mem WHERE id=?').get(idRow.id);

  db.prepare("UPDATE policy SET mode='read_only' WHERE id=1").run();
  const ro = p.recall(ctx, { q: '牙疼' });
  const roAfter = db.prepare('SELECT last_recalled, recall_count FROM mem WHERE id=?').get(idRow.id);
  ok('X02', 'read_only：召回有结果，但 last_recalled / recall_count 一分不动',
    ro.items.length > 0 && roAfter.last_recalled === before.last_recalled && roAfter.recall_count === before.recall_count,
    { hits: ro.items.length, before, roAfter });

  db.prepare("UPDATE policy SET mode='read_write' WHERE id=1").run();
  const rwNow = 1_800_000_000_000;
  const rw = p.recall({ ...ctx, now: rwNow }, { q: '牙疼' });
  const beforeAck = db.prepare('SELECT last_recalled, recall_count FROM mem WHERE id=?').get(idRow.id);
  const ack = p.ackContext({ ...ctx, now: rwNow }, { exposure_id: rw.exposure_id, includedIds: rw.items.map((i) => i.id) });
  const rwAfter = db.prepare('SELECT last_recalled, recall_count FROM mem WHERE id=?').get(idRow.id);
  ok('X03', 'read_write：召回只出候选不记账，确认注入后才 +1',
    rw.items.length > 0 && beforeAck.recall_count === before.recall_count
    && ack.applied === true && rwAfter.recall_count === before.recall_count + 1
    && rwAfter.last_recalled === rwNow,
    { beforeAck, ack, rwAfter });
  const again = p.ackContext({ ...ctx, now: rwNow }, { exposure_id: rw.exposure_id, includedIds: rw.items.map((i) => i.id) });
  const rwAfter2 = db.prepare('SELECT recall_count FROM mem WHERE id=?').get(idRow.id);
  ok('X03b', '重复确认幂等：不再加计数', again.applied === false && rwAfter2.recall_count === rwAfter.recall_count,
    { again, rwAfter2 });
  db.close();
}

// ---------------- X04：静态前缀 SHA 不变 ----------------
console.log('\n[C] 缓存友好');
{
  const db = openDb(':memory:');
  seedMems(db);
  const p = createMemoryPlugin(db, { allowedNamespaces: ['personal', 'chat'] });
  const h0 = p.buildPrefix();

  for (let i = 0; i < 10; i++) {
    p.recall(ctx, { q: '牙疼' });
    p.onMessage(ctx, { source_message_id: `x4-${i}`, session_id: 's4', ts: 1_700_000_001_000 + i, role: i % 2 ? 'assistant' : 'user', body: `第 ${i} 轮闲聊内容` });
    p.tools.drawer_open(ctx, { limit: 1 });
  }
  const h1 = p.buildPrefix();
  ok('X04', '10 轮对话 + 召回 + 抽屉后，静态前缀 SHA-256 不变',
    h0.sha256 === h1.sha256 && h0.items === h1.items, { h0: h0.sha256.slice(0, 12), h1: h1.sha256.slice(0, 12) });
  db.close();
}

// ---------------- X05：唤醒链路 ----------------
console.log('\n[C] 唤醒链路');
{
  const db = openDb(':memory:');
  seedMems(db);
  const p = createMemoryPlugin(db, { allowedNamespaces: ['personal', 'chat'] });
  const off = p.onWake(ctx);
  setConfig(db, 'flashback.wake_enabled', true, ctx);
  const on = p.onWake(ctx);
  const flashed = on.items.length
    ? p.tools.drawer_flash(ctx, { exposure_id: on.items[0].exposure_id, outcome: 'spoken' })
    : null;
  ok('X05', '唤醒默认 skipped=DISABLED；开启后给带凭证的候选；回执可提交',
    off.skipped === 'DISABLED' && on.items.length === 1 && typeof on.items[0].exposure_id === 'string'
    && flashed?.applied === true,
    { off: off.skipped, on: on.items.length, flashed: flashed?.applied });
  db.close();
}

// ---------------- X06：工具面 namespace 受限 ----------------
console.log('\n[C] 工具面越权');
{
  const db = openDb(':memory:');
  seedMems(db);
  const p = createMemoryPlugin(db, { allowedNamespaces: ['personal'] });
  p.onMessage(ctx, { source_message_id: 'x6-p', session_id: 's6', ts: 1_700_000_000_010, role: 'user', body: '私人域里的牙疼' });
  const leak = p.tools.archive_search(ctx, { q: '牙疼', namespace: 'task' });
  const okNs = p.tools.archive_search(ctx, { q: '牙疼', namespace: 'personal' });
  ok('X06', '未被授权的 namespace 在工具面直接返回空，不抛错也不泄露',
    leak.rows.length === 0 && leak.note === 'NAMESPACE_NOT_ALLOWED' && okNs.rows.length === 1,
    { leak: leak.note, ok: okNs.rows.length });
  db.close();
}

// ---------------- X07：重启恢复 + 幂等 ----------------
console.log('\n[C] 重启恢复');
{
  const dir = mkdtempSync(join(tmpdir(), 'zx-c-'));
  const path = join(dir, 'mem.db');
  let db = openDb(path);
  seedMems(db);
  let p = createMemoryPlugin(db, { allowedNamespaces: ['personal', 'chat'] });
  const first = p.onMessage(ctx, { source_message_id: 'x7-1', session_id: 's7', ts: 1_700_000_000_005, role: 'user', body: '重启前的一句话' });
  db.close();

  db = openDb(path);
  p = createMemoryPlugin(db, { allowedNamespaces: ['personal', 'chat'] });
  const replay = p.onMessage(ctx, { source_message_id: 'x7-1', session_id: 's7', ts: 1_700_000_000_005, role: 'user', body: '重启前的一句话' });
  const cont = p.onMessage(ctx, { source_message_id: 'x7-2', session_id: 's7', ts: 1_700_000_000_006, role: 'user', body: '重启后的一句' });
  const tr = p.tools.transcript(ctx, { session_id: 's7' });
  ok('X07', '重启后继续写、重放判 duplicate、ingest_id 跨进程一致、会话两轮齐全',
    replay.status === 'duplicate' && replay.ingest_id === first.ingest_id && cont.status === 'inserted' && tr.total === 2,
    { replay: replay.status, same_id: replay.ingest_id === first.ingest_id, cont: cont.status, total: tr.total });
  db.close();
}

// ---------------- X08：会话内抽屉去重 ----------------
console.log('\n[C] 抽屉去重');
{
  const db = openDb(':memory:');
  seedMems(db);
  const p = createMemoryPlugin(db, { allowedNamespaces: ['personal', 'chat'] });
  const round1 = p.tools.drawer_open(ctx, { limit: 2 });
  const round2 = p.tools.drawer_open(ctx, { limit: 2 });
  const ids1 = round1.items.map((i) => i.id);
  const ids2 = round2.items.map((i) => i.id);
  ok('X08', '同一会话内不重复递同一条',
    ids1.length > 0 && ids2.every((id) => !ids1.includes(id)),
    { ids1, ids2 });
  db.close();
}

console.log(`\n===== C 结果：${pass} 通过 / ${fails.length} 失败 =====`);
if (fails.length) { for (const f of fails) console.log('  FAIL ' + f); process.exit(1); }
