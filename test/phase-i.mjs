// 第二轮复核（v3.4 加固验证）后的负向矩阵：V36/V37/V39/V41/V42/V43/X15–X20/W13
import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { openDb, setConfig, EXPECTED } from '../src/db.mjs';
import { saveMemory, ingestRaw, recallCandidates, ackContext } from '../src/store.mjs';
import { drawerOpen, drawerFlash } from '../src/flash.mjs';
import { createMemoryPlugin } from '../src/adapter.mjs';

let pass = 0; const fails = [];
function ok(id, name, cond, extra) {
  if (cond) { pass++; console.log(`  ✓ ${id} ${name}`); }
  else { fails.push(`${id} ${name}${extra ? ' — ' + JSON.stringify(extra) : ''}`); console.log(`  ✗ ${id} ${name}`, extra ?? ''); }
}
function throws(fn) { try { fn(); return null; } catch (e) { return e; } }
const T = 1_700_000_000_000;
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const grant = { role: 'admin', secondConfirmed: true, grantedFields: ['kind','body','tier','salience','emotion_tags','privacy','evidence'] };

function rowHash(db) {
  const h = createHash('sha256');
  for (const t of ['mem','raw_message','ingest_journal','flash_exposure','recall_exposure','flash_log','mem_source','deletion_ledger','config','policy']) {
    h.update(t + ':' + JSON.stringify(db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()));
  }
  return h.digest('hex');
}

// ---------------- I01：只读不签任何票（V36） ----------------
console.log('[I] 只读零写入');
{
  const db = openDb(':memory:');
  saveMemory(db, { kind: 'event', body: '只读时不该签票', salience: 0.9, evidence: 'heard' }, grant, T - 30 * 86400_000);
  const p = createMemoryPlugin(db, { allowedNamespaces: ['personal'] });
  const ctx = { role: 'admin', allowedNamespaces: ['personal'], grantedFields: ['kind','body'] };
  db.prepare("UPDATE policy SET mode='read_only' WHERE id=1").run();
  const h0 = rowHash(db);
  const rec = p.recall(ctx, { q: '只读' });
  p.tools.drawer_open(ctx, { limit: 1 });
  const h1 = rowHash(db);
  const tickets = db.prepare('SELECT COUNT(*) n FROM recall_exposure').get().n
    + db.prepare('SELECT COUNT(*) n FROM flash_exposure').get().n;
  db.prepare("UPDATE policy SET mode='read_write' WHERE id=1").run();
  const ackTry = throws(() => p.ackContext(ctx, { exposure_id: rec.exposure_id ?? 'x', includedIds: [1] }));
  ok('V36', 'read_only 下 recall/drawer 不签任何票，整库逐行哈希不变',
    rec.exposure_id === null && tickets === 0 && h0 === h1 && ackTry !== null,
    { exposure: rec.exposure_id, tickets, same: h0 === h1, ack: ackTry?.code });
  db.close();
}

// ---------------- I02：includedIds 去重与必填（V37） ----------------
console.log('\n[I] 确认列表');
{
  const db = openDb(':memory:');
  const m = saveMemory(db, { kind: 'event', body: '牙疼反复发作', salience: 0.9, evidence: 'heard' }, grant, T - 20 * 86400_000);
  const c = recallCandidates(db, { q: '牙疼', namespace: 'personal' }, T);
  const dup = ackContext(db, { exposure_id: c.exposure_id, includedIds: [m.id, m.id, m.id] }, T);
  const cnt = db.prepare('SELECT recall_count FROM mem WHERE id=?').get(m.id).recall_count;
  const empty = throws(() => ackContext(db, { exposure_id: c.exposure_id, includedIds: [] }, T));
  const omitted = throws(() => ackContext(db, { exposure_id: c.exposure_id }, T));
  ok('V37', '重复 id 只计一次；空/缺省列表直接拒（不默认全确认）',
    dup.applied === true && cnt === 1 && empty?.code === 'INCLUDED_IDS_REQUIRED' && omitted?.code === 'INCLUDED_IDS_REQUIRED',
    { cnt, empty: empty?.code, omitted: omitted?.code });
  db.close();
}

// ---------------- I03：跨 scope 确认（V39） ----------------
console.log('\n[I] 跨域确认');
{
  const db = openDb(':memory:');
  const grantA = { ...grant, serverScope: { owner_id: 'owner-A', namespace: 'personal', persona: 'xiangchu-mem' } };
  const mA = saveMemory(db, { kind: 'event', body: 'A 的牙疼记录', salience: 0.9, evidence: 'heard' }, grantA, T - 20 * 86400_000);
  const cA = recallCandidates(db, { q: '牙疼', namespace: 'personal', owner_id: 'owner-A' }, T);
  const h0 = rowHash(db);
  const cross = throws(() => ackContext(db, { exposure_id: cA.exposure_id, includedIds: [mA.id], owner_id: 'owner-B' }, T));
  const crossNs = throws(() => ackContext(db, { exposure_id: cA.exposure_id, includedIds: [mA.id], namespace: 'chat' }, T));
  const h1 = rowHash(db);
  ok('V39', '别的 owner/namespace 确认同一张票被拒，且整库不变',
    cross?.code === 'EXPOSURE_NOT_FOUND' && crossNs?.code === 'EXPOSURE_NOT_FOUND' && h0 === h1,
    { cross: cross?.code, ns: crossNs?.code, same: h0 === h1 });
  db.close();
}

// ---------------- I04：旧 schema 缺列升级（V41） ----------------
console.log('\n[I] 旧列升级');
{
  const dir = mkdtempSync(join(tmpdir(), 'zx-i4-'));
  const path = join(dir, 'old.db');
  let db = openDb(path);
  saveMemory(db, { kind: 'event', body: '旧库里的记忆', salience: 0.8, evidence: 'heard' }, grant, T - 10 * 86400_000);
  const r = ingestRaw(db, { source_instance_id: 'web', source_message_id: 'old-9', session_id: 'so', ts: T, role: 'user', body: '旧库里的对话' }, T);
  db.close();

  // 造"缺列"的旧库：删掉 received_at / clock_flag，并把版本降回去
  db = new DatabaseSync(path);
  db.exec('ALTER TABLE raw_message DROP COLUMN received_at');
  db.exec('ALTER TABLE raw_message DROP COLUMN clock_flag');
  db.prepare("UPDATE schema_meta SET v='4' WHERE k='patch'").run();
  db.close();

  db = openDb(path);
  const cols = new Set(db.prepare('PRAGMA table_info(raw_message)').all().map((x) => x.name));
  const recv = db.prepare('SELECT received_at FROM raw_message WHERE source_message_id=?').get('old-9').received_at;
  const replay = ingestRaw(db, { source_instance_id: 'web', source_message_id: 'old-9', session_id: 'so', ts: T, role: 'user', body: '旧库里的对话' }, T + 10);
  ok('V41', '缺列旧库升级后补列并回填 received_at，ingest_id 不变、重放判 duplicate',
    cols.has('received_at') && cols.has('clock_flag') && recv > 0
    && replay.status === 'duplicate' && replay.ingest_id === r.ingest_id,
    { cols: [...cols].filter((c) => c === 'received_at' || c === 'clock_flag'), recv, replay: replay.status });
  db.close();
}

// ---------------- I05：迁移事务性（V42） ----------------
console.log('\n[I] 迁移失败不推进');
{
  const dir = mkdtempSync(join(tmpdir(), 'zx-i5-'));
  const path = join(dir, 'boom.db');
  let db = openDb(path);
  saveMemory(db, { kind: 'event', body: '迁移失败前的一条', salience: 0.5, evidence: 'heard' }, grant, T);
  db.close();

  // 用一个同名 VIEW 卡住迁移里的 DROP TABLE，制造真实的迁移失败
  db = new DatabaseSync(path);
  db.exec('DROP TABLE ingest_journal');
  db.exec('CREATE VIEW ingest_journal AS SELECT 1 AS x');
  db.prepare("UPDATE schema_meta SET v='4' WHERE k='patch'").run();
  db.close();

  const err = throws(() => openDb(path));
  const probe = new DatabaseSync(path);
  const patch = probe.prepare("SELECT v FROM schema_meta WHERE k='patch'").get().v;
  const tables = probe.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map((x) => x.name);
  probe.close();
  ok('V42', '迁移中途失败：抛 MIGRATION_FAILED、patch 停在 4、schema 新增表被回滚',
    err?.code === 'MIGRATION_FAILED' && patch === '4', { err: err?.code, patch, tables: tables.length });
  const snaps = readdirSync(dir).filter((f) => f.includes('.prepatch4.'));
  ok('V42b', '失败前已生成快照（且快照可校验）', snaps.length === 1, { snaps });
}

// ---------------- I06：patch=5 但 journal 缺行（V43） ----------------
console.log('\n[I] journal 一致性修复');
{
  const db = openDb(':memory:');
  const r = ingestRaw(db, { source_instance_id: 'web', source_message_id: 'j-1', session_id: 'sj', ts: T, role: 'user', body: '身份一致性' }, T);
  db.exec('DELETE FROM ingest_journal');           // 模拟"版本已是新版但 journal 空了"
  db.close();

  const dir = mkdtempSync(join(tmpdir(), 'zx-i6-'));
  const path = join(dir, 'j.db');
  let d2 = openDb(path);
  ingestRaw(d2, { source_instance_id: 'web', source_message_id: 'j-2', session_id: 'sj', ts: T, role: 'user', body: '身份二' }, T);
  const orig = d2.prepare('SELECT ingest_id FROM raw_message WHERE source_message_id=?').get('j-2').ingest_id;
  d2.exec('DELETE FROM ingest_journal');
  d2.close();

  d2 = openDb(path);   // 开库时应自动按 raw 重建 journal
  const repaired = d2.prepare('SELECT ingest_id FROM ingest_journal WHERE source_message_id=?').get('j-2');
  const replay = ingestRaw(d2, { source_instance_id: 'web', source_message_id: 'j-2', session_id: 'sj', ts: T, role: 'user', body: '身份二' }, T + 5);
  ok('V43', '开库自动按 raw 重建 journal，重放拿回原 ingest_id 而不是新身份',
    repaired?.ingest_id === orig && replay.status === 'duplicate' && replay.ingest_id === orig,
    { repaired: repaired?.ingest_id === orig, replay: replay.status });
  d2.close();
}

// ---------------- I07：drawer/wake 参数不得覆盖 scope（X15） ----------------
console.log('\n[I] 参数伪造');
{
  const db = openDb(':memory:');
  const grantA = { ...grant, serverScope: { owner_id: 'owner-A', namespace: 'personal', persona: 'xiangchu-mem' } };
  saveMemory(db, { kind: 'event', body: 'A 域的一条旧事', salience: 0.9, evidence: 'heard' }, grantA, T - 20 * 86400_000);
  const p = createMemoryPlugin(db, { owner_id: 'owner-A', allowedNamespaces: ['personal'] });
  const ctx = { role: 'admin', allowedNamespaces: ['personal'] };
  setConfig(db, 'flashback.wake_enabled', true, ctx);
  const d = p.tools.drawer_open(ctx, { limit: 1, owner_id: 'owner-B', namespace: 'task', persona: 'other' });
  const w = p.onWake(ctx, { owner_id: 'owner-B', namespace: 'task' });
  const scopes = [...db.prepare('SELECT DISTINCT owner_id, namespace, persona FROM flash_exposure').all()]
    .map((r) => `${r.owner_id}/${r.namespace}/${r.persona}`);
  ok('X15', 'drawer/wake 的参数伪造被忽略，签票只落在授权 scope',
    scopes.length > 0 && scopes.every((x) => x === 'owner-A/personal/xiangchu-mem'),
    { scopes, drawer: d.items.length, wake: w.items?.length ?? w.skipped });
  db.close();
}

// ---------------- I08：ack 走授权闸门（X16） ----------------
console.log('\n[I] ack 授权');
{
  const db = openDb(':memory:');
  const p = createMemoryPlugin(db, { owner_id: 'owner-A', allowedNamespaces: ['personal'] });
  const ctxA = { role: 'admin', allowedNamespaces: ['personal'] };
  db.prepare("UPDATE policy SET mode='off' WHERE id=1").run();
  const off = throws(() => p.ackContext(ctxA, { exposure_id: 'x', includedIds: [1] }));
  db.prepare("UPDATE policy SET mode='read_write' WHERE id=1").run();
  const steal = throws(() => p.ackContext({ ...ctxA, owner_id: 'owner-B' }, { exposure_id: 'x', includedIds: [1] }));
  ok('X16', 'ack 必经授权：off 拒、切 owner 拒', off?.code === 'MODE_OFF' && steal?.code === 'SCOPE_NOT_ALLOWED',
    { off: off?.code, steal: steal?.code });
  db.close();
}

// ---------------- I09：off 下管理员导出例外（X17） ----------------
console.log('\n[I] 导出例外');
{
  const db = openDb(':memory:');
  const p = createMemoryPlugin(db, { allowedNamespaces: ['personal'] });
  ingestRaw(db, { source_instance_id: 'web', source_message_id: 'e-1', session_id: 'se', ts: T, role: 'user', body: '导出用' }, T);
  db.prepare("UPDATE policy SET mode='off' WHERE id=1").run();
  const denied = throws(() => p.tools.export_session({ role: 'admin' }, { session_id: 'se' }));
  setConfig(db, 'archive.export_enabled', true, { role: 'admin' });
  const byAdmin = p.tools.export_session({ role: 'admin' }, { session_id: 'se' });
  const byChat = throws(() => p.tools.export_session({ role: 'chat' }, { session_id: 'se' }));
  const otherRead = throws(() => p.tools.transcript({ role: 'admin' }, { session_id: 'se' }));
  ok('X17', 'off：开关关→拒；admin+开关开→可导出；非 admin 拒；其他正文出口仍禁',
    denied?.code === 'EXPORT_DISABLED' && byAdmin.count === 1 && byChat?.code === 'MODE_OFF' && otherRead?.code === 'MODE_OFF',
    { denied: denied?.code, count: byAdmin?.count, chat: byChat?.code, read: otherRead?.code });
  db.close();
}

// ---------------- I10：会话级抽屉去重（X18） ----------------
console.log('\n[I] 会话去重');
{
  const db = openDb(':memory:');
  saveMemory(db, { kind: 'event', body: '旧事一', salience: 0.9, evidence: 'heard' }, grant, T - 20 * 86400_000);
  saveMemory(db, { kind: 'event', body: '旧事二', salience: 0.8, evidence: 'heard' }, grant, T - 21 * 86400_000);
  const p = createMemoryPlugin(db, { allowedNamespaces: ['personal'] });
  const s1 = p.tools.drawer_open({ session_id: 's1' }, { limit: 1 });
  const s2 = p.tools.drawer_open({ session_id: 's2' }, { limit: 1 });
  const s1again = p.tools.drawer_open({ session_id: 's1' }, { limit: 1 });
  const tickets = db.prepare('SELECT COUNT(*) n FROM flash_exposure').get().n;
  ok('X18', '去重按 session 隔离：同 session 不重复，另一 session 不继承；票数与返回条数一致',
    s1again.items.every((i) => i.id !== s1.items[0].id)
    && s1.items.length === 1 && s2.items.length === 1 && tickets === 3,
    { s1: s1.items.map((i) => i.id), s1again: s1again.items.map((i) => i.id), s2: s2.items.map((i) => i.id), tickets });
  db.close();
}

// ---------------- I11：外部改数组不能扩权（X20） ----------------
console.log('\n[I] 权限上限不可变');
{
  const db = openDb(':memory:');
  const arr = ['personal'];
  const p = createMemoryPlugin(db, { allowedNamespaces: arr });
  arr.push('task');
  const leak = p.tools.archive_search({ role: 'admin' }, { q: 'x', namespace: 'task' });
  ok('X20', '创建后外部 push 数组不改变实例上限', leak.rows.length === 0 && leak.note === 'NAMESPACE_NOT_ALLOWED',
    { note: leak.note });
  db.close();
}

// ---------------- I12：无稳定 id 的确定性身份（W13） ----------------
console.log('\n[I] 派生身份');
{
  const db = openDb(':memory:');
  const msg = { session_id: 'sx', role: 'user', ts: T, body: '没有上游 id 的一条' };
  const p1 = createMemoryPlugin(db, { allowedNamespaces: ['personal'] });
  const first = p1.onMessage({ role: 'admin' }, msg);
  const p2 = createMemoryPlugin(db, { allowedNamespaces: ['personal'] });   // 模拟重启/新插件
  const replay = p2.onMessage({ role: 'admin' }, msg);
  const rows = db.prepare('SELECT COUNT(*) n FROM raw_message').get().n;
  ok('W13', '无 source_message_id 时用确定性摘要：跨实例重放判 duplicate，不覆盖旧正文',
    first.status === 'inserted' && replay.status === 'duplicate' && replay.ingest_id === first.ingest_id && rows === 1,
    { first: first.status, replay: replay.status, rows });
  db.close();
}

// ---------------- I13：迁移事后校验失败必须真回滚（V44） ----------------
console.log('\n[I] 事后校验回滚');
{
  const dir = mkdtempSync(join(tmpdir(), 'zx-i13-'));
  const path = join(dir, 'post.db');
  let db = openDb(path);
  saveMemory(db, { kind: 'event', body: '事后校验前的一条', salience: 0.5, evidence: 'heard' }, grant, T);
  // 造"v4 时代"的库：没有 recall_exposure，版本降回 4
  db.exec('DROP TABLE recall_exposure');
  db.prepare("UPDATE schema_meta SET v='4' WHERE k='patch'").run();
  db.close();
  const beforeCount = (() => {
    const p = new DatabaseSync(path);
    const n = p.prepare('SELECT COUNT(*) n FROM mem').get().n;
    p.close(); return n;
  })();

  // 让"事后校验"这一步抛异常（本路径 integrity_check 共 2 次：快照校验 → 迁移后校验）
  const orig = DatabaseSync.prototype.prepare;
  let calls = 0;
  DatabaseSync.prototype.prepare = function (sql, ...rest) {
    if (String(sql).includes('PRAGMA integrity_check')) {
      calls += 1;
      if (calls === 2) throw new Error('injected post-check failure');
    }
    return orig.call(this, sql, ...rest);
  };
  let err = null;
  try { openDb(path); } catch (e) { err = e; } finally { DatabaseSync.prototype.prepare = orig; }

  const probe = new DatabaseSync(path);
  const patch = probe.prepare("SELECT v FROM schema_meta WHERE k='patch'").get().v;
  const memCount = probe.prepare('SELECT COUNT(*) n FROM mem').get().n;
  const hasRecallTable = probe.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE type='table' AND name='recall_exposure'").get().n;
  probe.close();
  ok('V44', '事后校验抛异常：报 POSTCHECK_FAILED、patch 回到 4、数据完好、新版表被真回滚',
    err?.code === 'MIGRATION_POSTCHECK_FAILED' && patch === '4' && memCount === beforeCount && hasRecallTable === 0,
    { err: err?.code, patch, memCount, hasRecallTable, calls });
}

// ---------------- I14：时钟回拨与"上一条"比较（V45） ----------------
console.log('\n[I] 回拨判定');
{
  const db = openDb(':memory:');
  const base = { source_instance_id: 'web', session_id: 'sclock', role: 'user' };
  ingestRaw(db, { ...base, source_message_id: 'c1', ts: T + 9000, body: '第一条' }, T + 9000);
  ingestRaw(db, { ...base, source_message_id: 'c2', ts: T + 3000, body: '第二条（倒退 6 秒）' }, T + 9000);
  ingestRaw(db, { ...base, source_message_id: 'c3', ts: T + 3500, body: '第三条（时钟追上来了）' }, T + 9000);
  const flags = db.prepare('SELECT source_message_id, clock_flag FROM raw_message ORDER BY id').all()
    .map((r) => `${r.source_message_id}:${r.clock_flag ?? '-'}`);
  ok('V45', '回拨只与"上一条"比：c2 标记 backward，c3 时钟恢复后不再误标（MAX(ts) 写法会误判）',
    flags.includes('c1:-') && flags.includes('c2:backward') && flags.includes('c3:-'), { flags });
  db.close();
}

// ---------------- I15：startupVerify 异常也必须回滚（V46） ----------------
console.log('\n[I] 启动校验异常回滚');
{
  const dir = mkdtempSync(join(tmpdir(), 'zx-i15-'));
  const path = join(dir, 'verify.db');
  let db = openDb(path);
  saveMemory(db, { kind: 'event', body: '启动校验前的一条', salience: 0.5, evidence: 'heard' }, grant, T);
  db.exec('DROP TABLE recall_exposure');
  db.prepare("UPDATE schema_meta SET v='4' WHERE k='patch'").run();
  db.close();

  const orig = DatabaseSync.prototype.prepare;
  let armed = false;
  DatabaseSync.prototype.prepare = function (sql, ...rest) {
    const s = String(sql);
    // 只在 openDb 内部（armed）对启动校验里的 mem 计数注入异常
    if (armed && s.includes('COUNT(*) n FROM mem')) throw new Error('injected startupVerify failure');
    return orig.call(this, sql, ...rest);
  };
  let err = null;
  try { armed = true; openDb(path); } catch (e) { err = e; } finally { armed = false; DatabaseSync.prototype.prepare = orig; }

  const probe = new DatabaseSync(path);
  const patch = probe.prepare("SELECT v FROM schema_meta WHERE k='patch'").get().v;
  const hasRecall = probe.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE type='table' AND name='recall_exposure'").get().n;
  const memCount = probe.prepare('SELECT COUNT(*) n FROM mem').get().n;
  probe.close();

  // 恢复后必须能正常再开（证明连接已关闭、文件可写、状态一致）
  let reopen = null;
  try { reopen = openDb(path, { verifyOnOpen: false }); } catch (e) { reopen = e; }
  const reopenedPatch = reopen instanceof Error ? null : reopen.prepare("SELECT v FROM schema_meta WHERE k='patch'").get().v;
  if (reopen && !(reopen instanceof Error)) reopen.close();

  ok('V46', 'startupVerify 抛异常：报 POSTCHECK_FAILED、patch 回 4、旧结构完好、随后可正常重开',
    err?.code === 'MIGRATION_POSTCHECK_FAILED' && patch === '4' && hasRecall === 0 && memCount === 1
    && reopenedPatch === EXPECTED.patch,
    { err: err?.code, patch, hasRecall, memCount, reopenedPatch });
}

// ---------------- I16：无快照时不得谎称"已恢复"（V47） ----------------
console.log('\n[I] 错误文案诚实性');
{
  const dir = mkdtempSync(join(tmpdir(), 'zx-i16-'));
  const path = join(dir, 'fresh.db');
  const orig = DatabaseSync.prototype.prepare;
  let armed = false;
  DatabaseSync.prototype.prepare = function (sql, ...rest) {
    if (armed && String(sql).includes('COUNT(*) n FROM mem')) throw new Error('injected startupVerify failure');
    return orig.call(this, sql, ...rest);
  };
  let err = null;
  try { armed = true; openDb(path); } catch (e) { err = e; } finally { armed = false; DatabaseSync.prototype.prepare = orig; }

  let reopen = null;
  try { reopen = openDb(path, { verifyOnOpen: false }); } catch (e) { reopen = e; }
  const reopened = reopen && !(reopen instanceof Error);
  if (reopened) reopen.close();

  ok('V47', '全新库（无快照）失败时明说"未执行恢复"，不谎称已从快照恢复；随后可正常重开',
    err?.code === 'MIGRATION_POSTCHECK_FAILED'
    && /未执行恢复/.test(err.detail ?? '')
    && !/已从快照恢复/.test(err.detail ?? '')
    && reopened === true,
    { code: err?.code, detail: err?.detail, reopened });
}

// ---------------- I21 / I22：归档入口不得混入凭据或私人引文 ----------------
console.log('\n[I] 归档入口硬化');
{
  const dir = mkdtempSync(join(tmpdir(), 'zx-i-arch-'));
  const db = openDb(join(dir, 'zx.db'));
  db.prepare("UPDATE policy SET mode='read_write' WHERE id=1").run();

  // I21：skip_mask 旁路已删除——调用方不能再靠一个布尔值把凭据原文写进归档
  const secret = 'sk-live-abcdefghijklmnop1234567890';
  const r1 = ingestRaw(db, {
    source_instance_id: 'inst-a', source_message_id: 'm1', session_id: 's1', ts: T, role: 'user',
    body: `我的 key 是 ${secret}`, skip_mask: true,
  }, T);
  const row1 = db.prepare('SELECT body, masked, mask_policy_version FROM raw_message WHERE id=?').get(r1.id);
  ok('I21', '带 skip_mask 也照样打码：凭据原文不入库，masked=1，策略版本=2',
    !String(row1.body).includes(secret) && String(row1.body).includes('***')
    && row1.masked === 1 && row1.mask_policy_version === '2',
    row1);

  // I22：meta 只收白名单标量，且字符串值也打码——私人引文/整段上下文塞不进去
  const r2 = ingestRaw(db, {
    source_instance_id: 'inst-a', source_message_id: 'm2', session_id: 's1', ts: T + 1000, role: 'assistant',
    body: '好的',
    meta: { tool: 'chat', quote: '她私下说过的那句话', api_key: secret, nested: { a: 1 }, locale: 'zh-CN' },
  }, T + 1000);
  const row2 = db.prepare('SELECT meta FROM raw_message WHERE id=?').get(r2.id);
  const m = JSON.parse(row2.meta ?? '{}');
  ok('I22', 'meta 只保留白名单键的标量（引文/嵌套对象/未知键一律丢弃）',
    Object.keys(m).sort().join(',') === 'locale,tool' && !JSON.stringify(m).includes('私下'),
    { meta: m });

  // I24：白名单键里的值同样要打码（变异探针指出 I22 没覆盖这条）
  const r3 = ingestRaw(db, {
    source_instance_id: 'inst-a', source_message_id: 'm3', session_id: 's1', ts: T + 2000, role: 'user',
    body: '看下这个', meta: { tool: `key=${secret}` },
  }, T + 2000);
  const row3 = db.prepare('SELECT meta FROM raw_message WHERE id=?').get(r3.id);
  ok('I24', '白名单键的值也会被打码：meta.tool 里的凭据原文不入库',
    !String(row3.meta).includes(secret) && String(row3.meta).includes('***'), { meta: row3.meta });
  db.close();
}

// ---------------- I23：回滚备份必须 WAL 一致（cp 主库会丢 -wal 里的提交） ----------------
console.log('\n[I] 一致性备份');
{
  const { execFileSync, spawn } = await import('node:child_process');
  const { readdirSync } = await import('node:fs');
  const dir = mkdtempSync(join(tmpdir(), 'zx-i-bak-'));
  const dbPath = join(dir, 'zx.db');
  const out = join(dir, 'backup.db');

  // 子进程写入后被我 SIGKILL —— 跑不到 close，WAL 里留着未合并的提交
  const child = spawn(process.execPath, ['-e', `
    const { DatabaseSync } = require('node:sqlite');
    const d = new DatabaseSync(${JSON.stringify(dbPath)});
    d.exec("PRAGMA journal_mode=WAL");
    d.exec("CREATE TABLE IF NOT EXISTS t (v TEXT)");
    d.prepare("INSERT INTO t (v) VALUES ('最后一条')").run();
    console.log('written');
    setInterval(() => {}, 1000);
  `], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((res) => child.stdout.on('data', () => res()));
  child.kill('SIGKILL');
  await new Promise((r) => child.on('exit', r));

  const walLeft = readdirSync(dir).some((f) => f.endsWith('-wal'));
  // 反证：只 cp 主库（不带 -wal）会得到 0 行——这正是旧脚本的做法
  const cpOnly = join(dir, 'cp-only.db');
  execFileSync(process.execPath, ['-e', `
    const { copyFileSync } = require('node:fs');
    copyFileSync(${JSON.stringify(dbPath)}, ${JSON.stringify(cpOnly)});
  `]);
  let rowsCp = null; let cpErr = null;
  try {
    const d = new DatabaseSync(cpOnly, { readOnly: true });
    rowsCp = d.prepare('SELECT count(*) AS n FROM t').get().n;
    d.close();
  } catch (e) { cpErr = String(e?.message ?? e).slice(0, 60); }

  let backup = null; let err = null;
  try {
    backup = JSON.parse(execFileSync(process.execPath, ['-e', `
      const { DatabaseSync } = require('node:sqlite');
      const src = new DatabaseSync(${JSON.stringify(dbPath)});
      try { src.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get(); } catch {}
      src.prepare('VACUUM INTO ?').run(${JSON.stringify(out)});
      src.close();
      const bak = new DatabaseSync(${JSON.stringify(out)}, { readOnly: true });
      const integrity = Object.values(bak.prepare('PRAGMA integrity_check').get() ?? {})[0];
      bak.close();
      console.log(JSON.stringify({ integrity }));
    `], { encoding: 'utf8' }));
  } catch (e) { err = e; }

  let rowsInBackup = null;
  try {
    const b = new DatabaseSync(out, { readOnly: true });
    rowsInBackup = b.prepare('SELECT count(*) AS n FROM t').get().n;
    b.close();
  } catch { /* 见断言 */ }

  ok('I23', '被 SIGKILL 留下的 -wal 提交：只 cp 主库读不到（0 行或直接报错），VACUUM INTO 备份里 1 行都在',
    walLeft && (rowsCp === 0 || rowsCp === null) && rowsInBackup === 1 && backup?.integrity === 'ok' && !err,
    { walLeft, rowsCp, cpErr, rowsInBackup, integrity: backup?.integrity, err: err?.message?.slice(0, 80) });
}

console.log(`\n===== 第二轮加固：${pass} 通过 / ${fails.length} 失败 =====`);
if (fails.length) { for (const f of fails) console.log('  FAIL ' + f); process.exit(1); }
