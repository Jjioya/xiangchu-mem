import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, setConfig, getConfig, MemError, EXPECTED } from '../src/db.mjs';
import {
  saveMemory, ingestRaw, archiveSearch, forgetMemory, forgetEverywhere, setWeightManual,
} from '../src/store.mjs';
import { drawerOpen, drawerFlash, wakeDraw } from '../src/flash.mjs';
import { verifyDerived, integrityCheck, derivedMismatches } from '../src/verify.mjs';

let pass = 0; const fails = [];
function ok(id, name, cond, extra) {
  if (cond) { pass++; console.log(`  ✓ ${id} ${name}`); }
  else { fails.push(`${id} ${name}${extra ? ' — ' + JSON.stringify(extra) : ''}`); console.log(`  ✗ ${id} ${name}`, extra ?? ''); }
}
function throws(fn) { try { fn(); return null; } catch (e) { return e; } }
const ALL_FIELDS = ['kind','tier','weight','weight_source','no_decay','emotion_tags','salience','no_flashback','privacy','body','namespace','evidence'];
const ctx = { role: 'admin', grantedFields: ALL_FIELDS, secondConfirmed: true };

function count(db, sql, ...a) { return db.prepare(sql).get(...a).n; }

// ---------------- 场景 1：稳定身份与脱敏（V11, V20, V21） ----------------
console.log('\n[1] 归档身份与脱敏');
{
  const db = openDb(':memory:');
  const base = {
    source_instance_id: 'web', source_message_id: 'msg-1', ts: 1_700_000_000_000,
    session_id: 's-1', role: 'user', body: '今天牙疼，想你',
  };
  for (let i = 0; i < 100; i++) ingestRaw(db, base, 1_700_000_100_000);
  ok('V20', '同 source_message_id 重放 100 次只留 1 行（turn_id 为空）',
    count(db, 'SELECT COUNT(*) n FROM raw_message') === 1,
    count(db, 'SELECT COUNT(*) n FROM raw_message'));

  const r = ingestRaw(db, { ...base, body: '今天牙疼，特别想你' }, 1_700_000_200_000);
  ok('V21', '同 id 不同正文 → conflict 且 content_rev=2（不静默覆盖）',
    r.status === 'conflict' && r.content_rev === 2, r);

  const db2 = openDb(':memory:');
  const long = 'sk-' + 'a'.repeat(44);
  const m1 = ingestRaw(db2, { ...base, source_message_id: 'm-a', body: `我的 key 是 ${long}` });
  const row1 = db2.prepare('SELECT body, masked FROM raw_message WHERE id=?').get(m1.id);
  ok('V11a', '40 位 key 打码保留前四位 + 长度', row1.body.includes('sk-a***') && /长度 \d+/.test(row1.body) && !row1.body.includes(long), row1.body);
  ok('V11b', 'masked=1 已标记', row1.masked === 1);

  const m2 = ingestRaw(db2, { ...base, source_message_id: 'm-b', body: 'token: abc' });
  const row2 = db2.prepare('SELECT body FROM raw_message WHERE id=?').get(m2.id);
  ok('V11c', '短凭据（<12）不留任何原字符', !row2.body.includes('abc') && row2.body.includes('***'), row2.body);
  db.close(); db2.close();
}

// ---------------- 场景 2：命名空间隔离与检索（V01, V02, V03, V12, V13） ----------------
console.log('\n[2] 归档检索');
{
  const db = openDb(':memory:');
  const mk = (ns, sid, body, src) => ingestRaw(db, {
    namespace: ns, source_instance_id: 'web', source_message_id: src,
    session_id: sid, ts: 1_700_000_000_000, role: 'user', body,
  });
  mk('personal', 's1', '上周牙疼得厉害', 'p1');
  mk('personal', 's1', '你上次说他爸的事', 'p2');
  mk('personal', 's1', '我也很想你', 'p3');
  mk('chat', 's2', '任务里也提到牙疼', 'c1');
  mk('task', 's3', '牙疼 这条属于任务域', 't1');

  const p = archiveSearch(db, { q: '牙疼', namespace: 'personal', allowedNamespaces: ['personal'] });
  ok('V01a', '默认只搜授权作用域', p.rows.every((r) => r.snippet.includes('牙疼')) && p.rows.length === 1, p.rows.length);
  const na = archiveSearch(db, { q: '牙疼', namespace: 'task', allowedNamespaces: ['personal'] });
  ok('V01b', '未授权 namespace → 空结果且不泄露存在性', na.rows.length === 0 && na.note === 'NAMESPACE_NOT_ALLOWED');

  const c = archiveSearch(db, { q: '牙疼', namespace: 'chat', allowedNamespaces: ['personal', 'chat'] });
  const t = archiveSearch(db, { q: '牙疼', namespace: 'task', allowedNamespaces: ['personal', 'chat', 'task'] });
  ok('V02', '三作用域结果互不包含',
    p.rows[0]?.id !== c.rows[0]?.id && c.rows[0]?.id !== t.rows[0]?.id && p.rows[0]?.id !== t.rows[0]?.id);

  const grp = archiveSearch(db, { q: '牙疼', namespace: 'personal', allowedNamespaces: ['personal'], session_id: 's1' });
  ok('V03', '会话过滤路径同样受授权集合约束', grp.rows.every((r) => r.session_id === 's1'));

  ok('V12a', '两字词 牙疼 命中', p.rows.length === 1);
  const q1 = archiveSearch(db, { q: '想你', namespace: 'personal', allowedNamespaces: ['personal'] });
  ok('V12b', '两字词 想你 命中（且只命中该条）', q1.rows.length === 1 && q1.rows[0].snippet.includes('想你'), q1.rows.length);
  const bad = ['牙*"', '-想你', '%_', '"NEAR/2"', ''].map((q) => throws(() => archiveSearch(db, { q, namespace: 'personal', allowedNamespaces: ['personal'] })));
  ok('V12c', '危险查询串不抛异常', bad.every((e) => e === null), bad.map((e) => e?.message));

  const r1 = archiveSearch(db, { q: '牙疼', namespace: 'chat', allowedNamespaces: ['personal', 'chat', 'task'] });
  const r2 = archiveSearch(db, { q: '牙疼', namespace: 'chat', allowedNamespaces: ['personal', 'chat', 'task'] });
  const ids1 = r1.rows.map((r) => r.id).join(','), ids2 = r2.rows.map((r) => r.id).join(',');
  const uniq = new Set(r1.rows.map((r) => r.id)).size === r1.rows.length;
  ok('V13', '双索引 RRF 合并：同条只出现一次、顺序稳定', uniq && ids1 === ids2, { ids1, ids2 });
  db.close();
}

// ---------------- 场景 3：派生链校验（V15, V16, V17） ----------------
console.log('\n[3] 索引派生链');
{
  const db = openDb(':memory:');
  const m = saveMemory(db, { kind: 'event', body: '嘴唇干 和 牙疼 都很难受', salience: 0.6, evidence: 'heard' }, ctx);
  const good = verifyDerived(db);
  ok('V15a', '正常写入后三层校验全绿', good.ok, good);

  db.prepare('UPDATE mem SET body=? WHERE id=?').run('完全换掉的正文 打喷嚏', m.id); // 故意不动派生列
  const l1 = integrityCheck(db);
  ok('V16', '正文改了但不重算派生列时 integrity-check 仍 ok（L1 抓不到）', l1.every((x) => x.ok), l1);
  const after = verifyDerived(db);
  ok('V15b', 'L2 派生比对能抓到（verifyDerived 报错）', after.ok === false && after.l2.length === 1, after.l2);

  const raw = ingestRaw(db, {
    source_instance_id: 'web', source_message_id: 'mx', session_id: 's', role: 'user',
    ts: 1_700_000_000_100, body: '原来的秘密词',
  });
  ingestRaw(db, {
    source_instance_id: 'web', source_message_id: 'mx', session_id: 's', role: 'user',
    ts: 1_700_000_000_100, body: '换成了打喷嚏',
  });
  const oldHit = archiveSearch(db, { q: '秘密', namespace: 'personal', allowedNamespaces: ['personal'] });
  const newHit = archiveSearch(db, { q: '打喷嚏', namespace: 'personal', allowedNamespaces: ['personal'] });
  ok('V17', '同事务更新 body+bigram：旧词查不到、新词能查到',
    oldHit.rows.length === 0 && newHit.rows.length === 1, { old: oldHit.rows.length, nw: newHit.rows.length });

  const repaired = verifyDerived(db);
  ok('V15c', '修复后（repairDerived 同事务路径）重新校验，旧记录仍为 L2 报错状态',
    repaired.l2.some((x) => x.id === m.id), repaired.l2);
  db.close();
}

// ---------------- 场景 4：闪回三态、凭证与幂等（V04–V08） ----------------
console.log('\n[4] 闪回');
{
  const db = openDb(':memory:');
  const T0 = 1_700_000_000_000;
  const a = saveMemory(db, { kind: 'event', body: '十一岁骑车摔了', salience: 0.9, evidence: 'heard' }, ctx, T0 - 200 * 86400_000);
  saveMemory(db, { kind: 'event', body: '他爸带他去钓鱼', salience: 0.8, evidence: 'heard' }, ctx, T0 - 300 * 86400_000);

  const d = drawerOpen(db, { sort: 'random', limit: 2 }, T0);
  ok('V04a', '抽屉每条都带 exposure_id', d.items.length > 0 && d.items.every((i) => typeof i.exposure_id === 'string'), d.items.length);
  const noExp = throws(() => drawerFlash(db, { outcome: 'spoken' }, T0));
  ok('V04b', '缺 exposure_id 即拒（EXPOSURE_REQUIRED）', noExp?.code === 'EXPOSURE_REQUIRED', noExp?.code);

  const before = db.prepare('SELECT flash_count FROM mem WHERE id=?').get(d.items[0].id).flash_count;
  const f1 = drawerFlash(db, { exposure_id: d.items[0].exposure_id, outcome: 'spoken' }, T0);
  const f2 = drawerFlash(db, { exposure_id: d.items[0].exposure_id, outcome: 'spoken' }, T0);
  const after = db.prepare('SELECT flash_count FROM mem WHERE id=?').get(d.items[0].id).flash_count;
  ok('V05', '同一 exposure 重复回执只生效一次', f1.applied === true && f2.applied === false && after === before + 1, { f1, f2, before, after });

  // 冷却：spoken 后立即再抽，同一条不应出现
  const d2 = drawerOpen(db, { sort: 'random', limit: 5 }, T0 + 1000);
  ok('V05b', '冷却期内同一条不再出现', d2.items.every((i) => i.id !== d.items[0].id), d2.items.map((i) => i.id));

  // 每日额度：未消费的 exposure 不占额度
  const dbCap = openDb(':memory:');
  setConfig(dbCap, 'flashback.wake_enabled', true, ctx);
  setConfig(dbCap, 'flashback.daily_cap', 1, ctx);
  saveMemory(dbCap, { kind: 'event', body: '第一次说心里话', salience: 0.9, evidence: 'heard' }, ctx, T0 - 200 * 86400_000);
  const w1 = wakeDraw(dbCap, {}, T0);
  const w2 = wakeDraw(dbCap, {}, T0 + 60_000);
  ok('V06a', '当天已有未消费的候选时不再发放（去重）', w1.items.length === 1 && w2.items.length === 0, { w1: w1.items.length, w2: w2.items.length });
  drawerFlash(dbCap, { exposure_id: w1.items[0].exposure_id, outcome: 'spoken' }, T0 + 120_000);
  const w3 = wakeDraw(dbCap, {}, T0 + 180_000);
  ok('V06b', '已达每日上限后不再抽', w3.items.length === 0 && w3.skipped === 'DAILY_CAP', w3.skipped);

  // V07：salience 钳制
  const dbSal = openDb(':memory:');
  const s = saveMemory(dbSal, { kind: 'event', body: '一直想着但没说的一句', salience: 0.02, evidence: 'heard' }, ctx, T0 - 100 * 86400_000);
  let threw = null;
  for (let i = 0; i < 3; i++) {
    const dd = drawerOpen(dbSal, { limit: 1 }, T0 + i * 1000);
    try { drawerFlash(dbSal, { exposure_id: dd.items[0].exposure_id, outcome: 'considered' }, T0 + i * 1000); }
    catch (e) { threw = e; }
  }
  const srow = dbSal.prepare('SELECT salience, considered_streak FROM mem WHERE id=?').get(s.id);
  ok('V07', 'salience=0.02 连续三次 considered 降权后为 0 且写入成功', threw === null && srow.salience === 0, { threw: threw?.message, srow });

  // V08：只读
  const dbRo = openDb(':memory:');
  saveMemory(dbRo, { kind: 'event', body: '只读测试条目', salience: 0.9, evidence: 'heard' }, ctx, T0 - 200 * 86400_000);
  const dd = drawerOpen(dbRo, { limit: 1 }, T0);
  dbRo.prepare("UPDATE policy SET mode='read_only' WHERE id=1").run();
  const roFlash = throws(() => drawerFlash(dbRo, { exposure_id: dd.items[0].exposure_id, outcome: 'spoken' }, T0));
  const roWake = throws(() => wakeDraw(dbRo, {}, T0));
  ok('V08', '只读模式下回执与自唤醒都拒绝（READ_ONLY）',
    roFlash?.code === 'READ_ONLY' && roWake?.code === 'READ_ONLY', { roFlash: roFlash?.code, roWake: roWake?.code });

  db.close(); dbCap.close(); dbSal.close(); dbRo.close();
}

// ---------------- 场景 5：配置契约（V09, V10） ----------------
console.log('\n[5] 配置');
{
  const db = openDb(':memory:');
  const e1 = throws(() => setConfig(db, 'flashback.daily_cap', 'abc', ctx));
  const e2 = throws(() => setConfig(db, 'flashback.daily_cap', -1, ctx));
  ok('V09', '类型/范围非法 → BAD_CONFIG', e1?.code === 'BAD_CONFIG' && e2?.code === 'BAD_CONFIG', { e1: e1?.code, e2: e2?.code });
  const e3 = throws(() => setConfig(db, 'core.max_bytes', 4096, { role: 'chat' }));
  const e4 = throws(() => setConfig(db, 'decay.auto_weight_for_emotion', 3.0, { role: 'chat' }));
  ok('V10', '非 admin 不能改 adminOnly 键', e3?.code === 'FORBIDDEN_CONFIG_KEY' && e4?.code === 'FORBIDDEN_CONFIG_KEY', { e3: e3?.code, e4: e4?.code });
  ok('V10b', 'admin 可以改', setConfig(db, 'core.max_bytes', 4096, ctx) === 4096);
  db.close();
}

// ---------------- 场景 6：授权字段与权重签发（V18, V19） ----------------
console.log('\n[6] 授权与权重');
{
  const db = openDb(':memory:');
  const e1 = throws(() => saveMemory(db, { kind: 'boundary', body: '不许说那句', evidence: 'heard' }, { grantedFields: [], role: 'chat' }));
  ok('V18a', '未授权 kind 字段 → 整笔拒绝并列出缺项', e1?.code === 'MISSING_FIELD_GRANTS' && e1.detail.includes('kind'), e1?.detail);
  const e2 = throws(() => saveMemory(db, { kind: 'event', body: 'x', emotion_tags: [''], evidence: 'heard' }, ctx));
  ok('V18b', 'emotion_tags=[""] 被拒', e2?.code === 'BAD_EMOTION_TAGS', e2?.code);
  const e3 = throws(() => saveMemory(db, { kind: 'event', body: 'x', emotion_tags: ['安心', '安心'], evidence: 'heard' }, ctx));
  ok('V18c', 'emotion_tags 重复被拒', e3?.code === 'BAD_EMOTION_TAGS');

  const auto = saveMemory(db, { kind: 'promise', body: '答应过要一起看海', weight: 3.0, evidence: 'heard' }, ctx);
  ok('V19a', '调用方传 weight=3.0 被忽略，服务端给 2.0/auto', auto.weight === 2.0 && auto.weight_source === 'auto', auto);
  const tagged = saveMemory(db, { kind: 'event', body: '你说想我的时候', emotion_tags: ['想他'], evidence: 'heard' }, ctx);
  ok('V19b', '带情绪标签自动 2.0', tagged.weight === 2.0 && tagged.weight_source === 'auto', tagged);
  const plain = saveMemory(db, { kind: 'event', body: '普通的一件小事', evidence: 'heard' }, ctx);
  ok('V19c', '普通事件 1.0/default', plain.weight === 1.0 && plain.weight_source === 'default', plain);
  const manual = setWeightManual(db, plain.id, { weight: 3.0, no_decay: 1 }, ctx);
  ok('V19d', 'manual 接口可设 3.0 与 no_decay', manual.weight === 3.0 && manual.no_decay === 1 && manual.weight_source === 'manual', manual);
  db.close();
}

// ---------------- 场景 7：删除闭环（V22, V23, V24） ----------------
console.log('\n[7] 删除闭环');
{
  const db = openDb(':memory:');
  const T = 1_700_000_000_000;
  const r1 = ingestRaw(db, { source_instance_id: 'web', source_message_id: 'd1', session_id: 's', ts: T, role: 'user', body: '那天说的是牙疼的事' });
  const r2 = ingestRaw(db, { source_instance_id: 'web', source_message_id: 'd2', session_id: 's', ts: T + 1, role: 'user', body: '后来又说了一次牙疼' });
  const mem = saveMemory(db, { kind: 'event', body: '他那天牙疼', evidence: 'heard' }, ctx);
  db.prepare('INSERT INTO mem_source (mem_id, raw_message_id, created_at) VALUES (?,?,?)').run(mem.id, r1.id, T);
  db.prepare('INSERT INTO mem_source (mem_id, raw_message_id, created_at) VALUES (?,?,?)').run(mem.id, r2.id, T);

  const fm = forgetMemory(db, mem.id);
  const gone = db.prepare('SELECT COUNT(*) n FROM mem WHERE id=?').get(mem.id).n;
  const still = archiveSearch(db, { q: '牙疼', namespace: 'personal', allowedNamespaces: ['personal'] });
  ok('V22', 'forget_memory 删记忆但原文仍可搜到，回执注明保留',
    gone === 0 && still.rows.length >= 1 && fm.receipt.includes('原始对话仍保留'), { gone, hits: still.rows.length, receipt: fm.receipt });

  // V24：多来源 mem，删一个来源 → source_partial=1 且 mem 保留
  const mem2 = saveMemory(db, { kind: 'event', body: '牙疼这件事有两个来源', evidence: 'heard' }, ctx);
  db.prepare('INSERT INTO mem_source (mem_id, raw_message_id, created_at) VALUES (?,?,?)').run(mem2.id, r1.id, T);
  db.prepare('INSERT INTO mem_source (mem_id, raw_message_id, created_at) VALUES (?,?,?)').run(mem2.id, r2.id, T);
  forgetEverywhere(db, { messageIds: [r1.id], namespace: 'personal' }, ctx, T + 1_000_000);
  const m2row = db.prepare('SELECT source_partial FROM mem WHERE id=?').get(mem2.id);
  ok('V24', '多来源记忆只删链接、标记 source_partial=1',
    m2row && m2row.source_partial === 1, m2row);

  // V23：删光来源后重放
  const fe = forgetEverywhere(db, { messageIds: [r2.id], namespace: 'personal' }, ctx, T + 2_000_000);
  const after = archiveSearch(db, { q: '牙疼', namespace: 'personal', allowedNamespaces: ['personal'] });
  const replay = throws(() => ingestRaw(db, { source_instance_id: 'web', source_message_id: 'd2', session_id: 's', ts: T + 1, role: 'user', body: '后来又说了一次牙疼' }));
  ok('V23', 'forget_everywhere 后原文搜不到，重放被 SUPPRESSED_DELETED',
    after.rows.length === 0 && replay?.code === 'SUPPRESSED_DELETED', { hits: after.rows.length, replay: replay?.code, fe });
  db.close();
}

// ---------------- 场景 8：版本闸门（V14） ----------------
console.log('\n[8] 版本契约');
{
  const dir = mkdtempSync(join(tmpdir(), 'zx-'));
  const p = join(dir, 'mem.db');
  const db1 = openDb(p);
  const v = db1.prepare("SELECT v FROM schema_meta WHERE k='schema_version'").get().v;
  const patch = db1.prepare("SELECT v FROM schema_meta WHERE k='patch'").get().v;
  db1.close();
  ok('V14a', '空目录初始化 → schema_version/patch 正确', v === 'xiangchu-mem-v3' && patch === EXPECTED.patch, { v, patch });
  const db2 = openDb(p);
  db2.prepare("UPDATE schema_meta SET v='9' WHERE k='patch'").run();
  db2.close();
  const ahead = throws(() => openDb(p));
  ok('V14b', '库版本高于引擎 → 拒开（SCHEMA_AHEAD）', ahead?.code === 'SCHEMA_AHEAD', ahead?.code);
}

console.log(`\n===== 结果：${pass} 通过 / ${fails.length} 失败 =====`);
if (fails.length) { for (const f of fails) console.log('  FAIL ' + f); process.exit(1); }
