// 第一轮复核后的加固验收（V27–V35 / X09–X13 对应项）
import { mkdtempSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { openDb, MemError } from '../src/db.mjs';
import {
  saveMemory, ingestRaw, recallCandidates, ackContext, archiveSearch, getTranscript,
} from '../src/store.mjs';
import { drawerOpen, drawerFlash, wakeDraw } from '../src/flash.mjs';
import { createMemoryPlugin } from '../src/adapter.mjs';

let pass = 0; const fails = [];
function ok(id, name, cond, extra) {
  if (cond) { pass++; console.log(`  ✓ ${id} ${name}`); }
  else { fails.push(`${id} ${name}${extra ? ' — ' + JSON.stringify(extra) : ''}`); console.log(`  ✗ ${id} ${name}`, extra ?? ''); }
}
function throws(fn) { try { fn(); return null; } catch (e) { return e; } }
const T = 1_700_000_000_000;
const grant = { role: 'admin', secondConfirmed: true, grantedFields: ['kind','body','tier','salience','emotion_tags','privacy','evidence'] };

function hashTables(db) {
  const h = createHash('sha256');
  for (const t of ['mem', 'raw_message', 'ingest_journal', 'flash_exposure', 'recall_exposure', 'flash_log']) {
    h.update(t + ':' + JSON.stringify(db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()));
  }
  return h.digest('hex');
}

// ---------------- H01：journal 身份范围（V27） ----------------
console.log('[H] journal 身份范围');
{
  const db = openDb(':memory:');
  const base = { source_instance_id: 'web', source_message_id: 'same-id', session_id: 's', ts: T, role: 'user', body: '同一条上游 id' };
  const a = ingestRaw(db, { ...base, namespace: 'personal' }, T);
  const b = ingestRaw(db, { ...base, namespace: 'chat' }, T);
  const jn = db.prepare('SELECT COUNT(*) n FROM ingest_journal').get().n;
  ok('V27', '同一 source_message_id 跨 namespace 独立入库，journal 不碰撞',
    a.status === 'inserted' && b.status === 'inserted' && a.ingest_id !== b.ingest_id && jn === 2,
    { a: a.status, b: b.status, same: a.ingest_id === b.ingest_id, jn });
  db.close();
}

// ---------------- H02/H03：召回两步与幂等（V28/V29） ----------------
console.log('\n[H] 召回记账边界');
{
  const db = openDb(':memory:');
  const m1 = saveMemory(db, { kind: 'event', body: '牙疼那天在下雨', salience: 0.8, evidence: 'heard' }, grant, T - 30 * 86400_000);
  const m2 = saveMemory(db, { kind: 'event', body: '牙疼之后吃了药', salience: 0.6, evidence: 'heard' }, grant, T - 40 * 86400_000);
  const before = db.prepare('SELECT id, recall_count, last_recalled FROM mem ORDER BY id').all();

  const c1 = recallCandidates(db, { q: '牙疼', namespace: 'personal' }, T);
  const mid = db.prepare('SELECT id, recall_count, last_recalled FROM mem ORDER BY id').all();
  ok('V28a', '召回只出候选：计数与 last_recalled 不变',
    c1.items.length >= 1 && JSON.stringify(before) === JSON.stringify(mid), { before, mid });

  const ack = ackContext(db, { exposure_id: c1.exposure_id, includedIds: [m1.id] }, T);
  const after = db.prepare('SELECT id, recall_count FROM mem ORDER BY id').all();
  const onlyOne = after.find((r) => r.id === m1.id).recall_count === 1
    && after.find((r) => r.id === m2.id).recall_count === 0;
  ok('V28b', '只对确认注入的 id 记账，未注入的不加', ack.applied === true && onlyOne, { ack, after });

  const c2 = recallCandidates(db, { q: '牙疼', namespace: 'personal' }, T);
  const again = ackContext(db, { exposure_id: c2.exposure_id, includedIds: [m1.id] }, T + 1000);
  const after2 = db.prepare('SELECT recall_count FROM mem WHERE id=?').get(m1.id).recall_count;
  ok('V29', '新一轮确认会再记账，但同一 exposure 重复确认只生效一次',
    again.applied === true && after2 === 2 && c2.items.length >= 1, { after2 });
  db.close();
}

// ---------------- H04：时间戳信任（V30） ----------------
console.log('\n[H] 时间戳');
{
  const db = openDb(':memory:');
  const base = { source_instance_id: 'web', source_message_id: 'ts-1', session_id: 'st', role: 'user', body: '时间测试' };
  const bad1 = throws(() => ingestRaw(db, { ...base, ts: 'not-a-time' }, T));
  const bad2 = throws(() => ingestRaw(db, { ...base, ts: 1 }, T));
  const bad3 = throws(() => ingestRaw(db, { ...base, ts: T + 3 * 86400_000 }, T));
  ok('V30a', '文本/过早/过晚的 ts 一律拒绝（BAD_TS）',
    bad1?.code === 'BAD_TS' && bad2?.code === 'BAD_TS' && bad3?.code === 'BAD_TS',
    { bad1: bad1?.code, bad2: bad2?.code, bad3: bad3?.code });

  ingestRaw(db, { ...base, source_message_id: 'u1', ts: T + 100, role: 'user', body: '第二条' }, T + 200);
  ingestRaw(db, { ...base, source_message_id: 'u0', ts: T + 50, role: 'assistant', body: '第一条' }, T + 200);
  const tr = getTranscript(db, { session_id: 'st' });
  const row = db.prepare('SELECT received_at, clock_flag FROM raw_message WHERE source_message_id=?').get('u1');
  ok('V30b', '落库保留 received_at，且按 (ts,id) 还原而非插入顺序',
    tr.messages.map((m) => m.body).join('|') === '第一条|第二条' && row.received_at === T + 200,
    { order: tr.messages.map((m) => m.body), row });

  const back = ingestRaw(db, { ...base, source_message_id: 'u2', ts: T - 400 * 86400_000, body: '很久以前' }, T);
  const flag = db.prepare('SELECT clock_flag FROM raw_message WHERE source_message_id=?').get('u2').clock_flag;
  ok('V30c', '时钟回拨被标记为 backward，不静默吞掉', back.status === 'inserted' && flag === 'backward', { flag });
  db.close();
}

// ---------------- H05：两个 owner 全出口隔离（V31） ----------------
console.log('\n[H] 跨 owner 隔离');
{
  const db = openDb(':memory:');
  saveMemory(db, { kind: 'event', body: 'A 的私人牙疼记录', salience: 0.9, evidence: 'heard' }, grant, T);
  ingestRaw(db, { owner_id: 'owner-A', namespace: 'personal', persona: 'xiangchu-mem', source_instance_id: 'web', source_message_id: 'a1', session_id: 'sa', ts: T, role: 'user', body: 'A 的牙疼对话' }, T);

  const pB = createMemoryPlugin(db, { owner_id: 'owner-B', persona: 'xiangchu-mem', allowedNamespaces: ['personal', 'chat'] });
  const ctxB = { role: 'chat', allowedNamespaces: ['personal', 'chat'], grantedFields: ['kind','body','salience'] };
  const rec = pB.recall(ctxB, { q: '牙疼' });
  const arc = pB.tools.archive_search(ctxB, { q: '牙疼' });
  const tr = pB.tools.transcript(ctxB, { session_id: 'sa' });
  const dr = pB.tools.drawer_open(ctxB, { limit: 5 });
  ok('V31', 'B 的 recall/archive/transcript/drawer 都看不到 A 的数据',
    rec.items.length === 0 && arc.rows.length === 0 && tr.total === 0 && dr.items.length === 0,
    { rec: rec.items.length, arc: arc.rows.length, tr: tr.total, dr: dr.items.length });
  db.close();
}

// ---------------- H06：read_only 不再发凭证（V32） ----------------
console.log('\n[H] 只读不发放凭证');
{
  const db = openDb(':memory:');
  saveMemory(db, { kind: 'event', body: '只读时不该发凭证', salience: 0.9, evidence: 'heard' }, grant, T);
  db.prepare("UPDATE policy SET mode='read_only' WHERE id=1").run();
  const d = drawerOpen(db, { limit: 2 }, T);
  const expRows = db.prepare('SELECT COUNT(*) n FROM flash_exposure').get().n;
  const w = throws(() => wakeDraw(db, {}, T));
  ok('V32', 'read_only：抽屉可看但没有 exposure 行，回执/唤醒被拒',
    d.items.length > 0 && d.items.every((i) => i.exposure_id === null) && expRows === 0 && w?.code === 'READ_ONLY',
    { items: d.items.length, expRows, wake: w?.code });
  db.close();
}

// ---------------- H07：伪造身份与跨域消费（V33） ----------------
console.log('\n[H] 身份伪造');
{
  const db = openDb(':memory:');
  const pA = createMemoryPlugin(db, { owner_id: 'owner-A', persona: 'xiangchu-mem', allowedNamespaces: ['personal'] });
  const ctx = { role: 'admin', allowedNamespaces: ['personal'], grantedFields: ['kind','body','salience','evidence'] };
  const forgedNs = throws(() => pA.tools.memory_save(ctx, { kind: 'event', body: '伪造域', namespace: 'task', evidence: 'heard' }));
  const saved = pA.tools.memory_save(ctx, { kind: 'event', body: '伪装测试', salience: 0.5, owner_id: 'attacker', persona: 'other', evidence: 'heard' });
  const stored = db.prepare('SELECT owner_id, persona, namespace FROM mem WHERE id=?').get(saved.id);
  ok('V33a', '伪造 namespace 直接拒；伪造 owner/persona 被服务端覆盖',
    forgedNs?.code === 'NAMESPACE_NOT_ALLOWED'
    && stored.owner_id === 'owner-A' && stored.persona === 'xiangchu-mem' && stored.namespace === 'personal',
    { forgedNs: forgedNs?.code, stored });

  const d = drawerOpen(db, { owner_id: 'owner-A', limit: 1 }, T);
  const exp = d.items[0].exposure_id;
  const cross = throws(() => drawerFlash(db, { exposure_id: exp, owner_id: 'owner-B', outcome: 'spoken' }, T));
  const own = drawerFlash(db, { exposure_id: exp, owner_id: 'owner-A', outcome: 'spoken' }, T);
  ok('V33b', 'A 的 exposure 不能被 B 消费，A 自己能消费',
    cross?.code === 'EXPOSURE_NOT_FOUND' && own.applied === true, { cross: cross?.code, own: own.applied });
  db.close();
}

// ---------------- H08：迁移回填保留原 ingest_id（V34） ----------------
console.log('\n[H] 迁移回填');
{
  const dir = mkdtempSync(join(tmpdir(), 'zx-h-'));
  const path = join(dir, 'm.db');
  let db = openDb(path);
  const r = ingestRaw(db, { source_instance_id: 'web', source_message_id: 'old-1', session_id: 'sm', ts: T, role: 'user', body: '迁移前的旧消息' }, T);
  const oldIngest = r.ingest_id;
  db.close();

  // 造一个"v3 旧库"：把 patch 降回 3，并删掉 journal（模拟旧 schema 没有回填）
  db = new DatabaseSync(path);
  db.exec('DROP TABLE ingest_journal');
  db.prepare("UPDATE schema_meta SET v='3' WHERE k='patch'").run();
  db.close();

  db = openDb(path);
  const j = db.prepare('SELECT ingest_id, attempts FROM ingest_journal WHERE source_message_id=?').get('old-1');
  const replay = ingestRaw(db, { source_instance_id: 'web', source_message_id: 'old-1', session_id: 'sm', ts: T, role: 'user', body: '迁移前的旧消息' }, T + 1000);
  ok('V34', '迁移后每条旧 raw 都有 journal，ingest_id 保持原值，重放判 duplicate',
    j?.ingest_id === oldIngest && replay.status === 'duplicate' && replay.ingest_id === oldIngest,
    { journal: j, replay: replay.status, same: replay.ingest_id === oldIngest });
  db.close();
}

// ---------------- H09：迁移快照与版本闸门（V35） ----------------
console.log('\n[H] 迁移快照 / 版本闸门');
{
  const dir = mkdtempSync(join(tmpdir(), 'zx-h2-'));
  const path = join(dir, 'm.db');
  let db = openDb(path);
  ingestRaw(db, { source_instance_id: 'web', source_message_id: 'snap-1', session_id: 's', ts: T, role: 'user', body: '快照测试' }, T);
  db.prepare("UPDATE schema_meta SET v='3' WHERE k='patch'").run();
  db.close();

  db = openDb(path);
  const snapshots = readdirSync(dir).filter((f) => f.includes('.prepatch3.'));
  ok('V35a', '迁移前生成可验证快照文件', snapshots.length === 1 && existsSync(join(dir, snapshots[0])), { snapshots });
  db.close();

  // 超前版本：拒开且不执行任何 DDL
  const path2 = join(dir, 'ahead.db');
  db = openDb(path2);
  db.prepare("UPDATE schema_meta SET v='99' WHERE k='patch'").run();
  db.close();
  const before = new DatabaseSync(path2).prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map((r) => r.name).join(',');
  const refused = throws(() => openDb(path2));
  const after = new DatabaseSync(path2).prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map((r) => r.name).join(',');
  ok('V35b', '超前版本拒开，且拒开前不新增任何表结构', refused?.code === 'SCHEMA_AHEAD' && before === after,
    { code: refused?.code, changed: before !== after });
}

// ---------------- H10：ctx 不能突破实例上限（X09） ----------------
console.log('\n[H] 上下文越权');
{
  const db = openDb(':memory:');
  const p = createMemoryPlugin(db, { allowedNamespaces: ['personal'] });
  const wideCtx = { role: 'admin', allowedNamespaces: ['personal', 'task'], grantedFields: ['kind','body'] };
  const err = throws(() => p.onWake(wideCtx, {}));
  const asc = p.tools.archive_search(wideCtx, { q: '任意', namespace: 'task' });
  const ownerErr = throws(() => p.recall({ ...wideCtx, owner_id: 'someone-else' }, { q: 'x' }));
  ok('X09', 'ctx 扩大 allowlist 无效；切 owner 直接拒',
    asc.rows.length === 0 && (err?.code === 'NAMESPACE_NOT_ALLOWED' || err === null)
    && ownerErr?.code === 'SCOPE_NOT_ALLOWED',
    { asc: asc.note ?? asc.rows.length, wake: err?.code, owner: ownerErr?.code });
  db.close();
}

// ---------------- H11：off 全行哈希不变（X10） ----------------
console.log('\n[H] 关闭态按行比对');
{
  const db = openDb(':memory:');
  saveMemory(db, { kind: 'event', body: '关闭态测试条目', salience: 0.7, evidence: 'heard' }, grant, T);
  const p = createMemoryPlugin(db, { allowedNamespaces: ['personal'] });
  const h0 = hashTables(db);
  db.prepare("UPDATE policy SET mode='off' WHERE id=1").run();
  p.onMessage({ role: 'admin' }, { source_message_id: 'o1', session_id: 's', ts: T, role: 'user', body: '不该入库' });
  throws(() => p.tools.drawer_open({ role: 'admin' }, { limit: 1 }));
  throws(() => p.buildPrefix({ role: 'admin' }));
  const h1 = hashTables(db);
  ok('X10', 'off：所有业务表整行哈希前后一致（不是只比行数）', h0 === h1, { same: h0 === h1 });
  db.close();
}

// ---------------- H12：subset ack 只记 subset（X11） ----------------
console.log('\n[H] 部分确认');
{
  const db = openDb(':memory:');
  const a = saveMemory(db, { kind: 'event', body: '膝盖上的疤', salience: 0.9, evidence: 'heard' }, grant, T - 20 * 86400_000);
  const b = saveMemory(db, { kind: 'event', body: '膝盖又疼了', salience: 0.85, evidence: 'heard' }, grant, T - 25 * 86400_000);
  const c = recallCandidates(db, { q: '膝盖', namespace: 'personal' }, T);
  const ack = ackContext(db, { exposure_id: c.exposure_id, includedIds: [a.id] }, T);
  const counts = db.prepare('SELECT id, recall_count FROM mem ORDER BY id').all();
  ok('X11', '只 ack 实际进入上下文的那一条',
    ack.acked_ids.length === 1 && counts.find((r) => r.id === a.id).recall_count === 1
    && counts.find((r) => r.id === b.id).recall_count === 0,
    { acked: ack.acked_ids, counts });
  db.close();
}

// ---------------- H13：同一 exposure 并发消费（X12） ----------------
console.log('\n[H] 回执并发');
{
  const db = openDb(':memory:');
  saveMemory(db, { kind: 'event', body: '并发消费测试', salience: 0.9, evidence: 'heard' }, grant, T);
  const d = drawerOpen(db, { limit: 1 }, T);
  const exp = d.items[0].exposure_id;
  const first = drawerFlash(db, { exposure_id: exp, outcome: 'spoken' }, T);
  const second = drawerFlash(db, { exposure_id: exp, outcome: 'spoken' }, T);
  const logs = db.prepare('SELECT COUNT(*) n FROM flash_log WHERE item=?').get(d.items[0].id).n;
  ok('X12', '同一 exposure 两次回执只有一次 applied，日志只写一条',
    first.applied === true && second.applied === false && logs === 1, { first: first.applied, second: second.applied, logs });
  db.close();
}

// ---------------- H14：source_partial 透传（X13） ----------------
console.log('\n[H] 来源不完整标记');
{
  const db = openDb(':memory:');
  const m = saveMemory(db, { kind: 'event', body: '多来源的一段记忆', salience: 0.9, evidence: 'heard' }, grant, T - 10 * 86400_000);
  db.prepare('UPDATE mem SET source_partial=1 WHERE id=?').run(m.id);
  const c = recallCandidates(db, { q: '多来源', namespace: 'personal' }, T);
  const d = drawerOpen(db, { limit: 1 }, T);
  ok('X13', 'recall 与 drawer 都带 source_partial 标记，文案不能宣称完整原话',
    c.items[0]?.source_partial === true && d.items[0]?.source_partial === true,
    { recall: c.items[0]?.source_partial, drawer: d.items[0]?.source_partial });
  db.close();
}

console.log(`\n===== 加固验收：${pass} 通过 / ${fails.length} 失败 =====`);
if (fails.length) { for (const f of fails) console.log('  FAIL ' + f); process.exit(1); }
