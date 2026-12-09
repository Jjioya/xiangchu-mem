// 阶段 S5：覆盖链（supersedes / superseded_by）、四项事务校验、heard 优先排序与 5 步环检测
import { openDb } from '../src/db.mjs';
import { saveMemory, recallCandidates, resolveSupersedeChain } from '../src/store.mjs';

let pass = 0; const fails = [];
function ok(id, name, cond, extra) {
  if (cond) { pass++; console.log(`  ✓ ${id} ${name}`); }
  else { fails.push(`${id} ${name}${extra ? ' — ' + JSON.stringify(extra) : ''}`); console.log(`  ✗ ${id} ${name}`, extra ?? ''); }
}
function throws(fn) { try { fn(); return null; } catch (e) { return e; } }

const T = 1_700_000_000_000;
const grant = {
  role: 'admin',
  secondConfirmed: true,
  grantedFields: ['kind', 'body', 'tier', 'salience', 'emotion_tags', 'privacy', 'evidence', 'time_precision', 'supersedes'],
};

console.log('[S5] 覆盖链与证据优先级');

// S501：A → B 覆盖链、旧条 status 保持 active、默认过滤 & include_superseded=true
{
  const db = openDb(':memory:');
  const a = saveMemory(db, { kind: 'preference', body: '以前喜欢喝拿铁加糖', salience: 0.8, evidence: 'heard' }, grant, T - 10 * 86400_000);
  const b = saveMemory(db, { kind: 'preference', body: '现在改喝美式不加糖，拿铁太甜了', salience: 0.8, evidence: 'heard', supersedes: a.id }, grant, T);

  const rowA = db.prepare('SELECT id, status, supersedes, superseded_by FROM mem WHERE id=?').get(a.id);
  const rowB = db.prepare('SELECT id, status, supersedes, superseded_by FROM mem WHERE id=?').get(b.id);
  ok('S501a', 'A→B 写入后：B.supersedes=A、A.superseded_by=B、且 A.status 保持 active',
    rowB.supersedes === a.id && rowA.superseded_by === b.id && rowA.status === 'active' && rowB.status === 'active',
    { rowA, rowB });

  const defRecall = recallCandidates(db, { q: '拿铁' }, T);
  ok('S501b', '默认 recallCandidates 过滤 superseded_by IS NULL，只返回最新条 B',
    defRecall.items.length === 1 && defRecall.items[0].id === b.id,
    defRecall.items.map((i) => ({ id: i.id, superseded_by: i.superseded_by })));

  const withSup = recallCandidates(db, { q: '拿铁', include_superseded: true }, T);
  const gotA = withSup.items.find((i) => i.id === a.id);
  const gotB = withSup.items.find((i) => i.id === b.id);
  ok('S501c', 'include_superseded=true 时返回 A 和 B，且旧条带出 superseded_by=B.id',
    withSup.items.length === 2 && gotA?.superseded_by === b.id && gotB?.superseded_by === null,
    withSup.items.map((i) => ({ id: i.id, superseded_by: i.superseded_by })));
  db.close();
}

// S502：三条校验反例（不存在 / 跨 namespace / 已盖过）+ 事务失败零新增
{
  const db = openDb(':memory:');
  const a = saveMemory(db, { kind: 'event', body: '旧版本记录', salience: 0.6 }, grant, T - 5 * 86400_000);
  const b = saveMemory(db, { kind: 'event', body: '新版本记录', salience: 0.6, supersedes: a.id }, grant, T);
  const before = db.prepare('SELECT COUNT(*) n FROM mem').get().n;

  const eMissing = throws(() => saveMemory(db, { kind: 'event', body: '指向不存在的 id', supersedes: 99999 }, grant, T));
  const eScope = throws(() => saveMemory(db, { kind: 'event', body: '跨 namespace 覆盖', supersedes: b.id }, {
    ...grant,
    serverScope: { owner_id: 'owner-1', namespace: 'work', persona: 'xiangchu-mem' },
  }, T));
  const eAlready = throws(() => saveMemory(db, { kind: 'event', body: '重复覆盖已盖过的 A', supersedes: a.id }, grant, T));
  const after = db.prepare('SELECT COUNT(*) n FROM mem').get().n;

  ok('S502a', '三条校验反例直接抛出精确 MemError 码（MISSING / SCOPE_MISMATCH / ALREADY_SUPERSEDED）',
    eMissing?.code === 'SUPERSEDES_TARGET_MISSING'
    && eScope?.code === 'SUPERSEDES_SCOPE_MISMATCH'
    && eAlready?.code === 'SUPERSEDES_ALREADY_SUPERSEDED',
    { eMissing: eMissing?.code, eScope: eScope?.code, eAlready: eAlready?.code });

  ok('S502b', '校验失败事务回滚，mem 表零新增',
    before === 2 && after === 2, { before, after });
  db.close();
}

// S503：inferred 盖 heard 报错 & heard 盖 inferred 放行 & INSERT 失败事务回滚零新增
{
  const db = openDb(':memory:');
  const heard = saveMemory(db, { kind: 'preference', body: '原话：不吃香菜', evidence: 'heard' }, grant, T - 1000);
  const inferred = saveMemory(db, { kind: 'preference', body: '推测：大概喜欢清淡口味', evidence: 'inferred' }, grant, T - 1000);
  const count0 = db.prepare('SELECT COUNT(*) n FROM mem').get().n;

  const blocked = throws(() => saveMemory(db, {
    kind: 'preference', body: '推测：现在吃香菜了', evidence: 'inferred', supersedes: heard.id,
  }, grant, T));
  const count1 = db.prepare('SELECT COUNT(*) n FROM mem').get().n;
  const heardAfter = db.prepare('SELECT superseded_by FROM mem WHERE id=?').get(heard.id).superseded_by;
  ok('S503a', 'inferred 覆盖 heard 抛 INFERRED_CANNOT_OVERRIDE_HEARD，零新增且旧条不变',
    blocked?.code === 'INFERRED_CANNOT_OVERRIDE_HEARD' && count1 === count0 && heardAfter === null,
    { code: blocked?.code, count0, count1, heardAfter });

  const allowed = saveMemory(db, {
    kind: 'preference', body: '原话：其实喜欢吃辣的清淡口味', evidence: 'heard', supersedes: inferred.id,
  }, grant, T);
  const infAfter = db.prepare('SELECT superseded_by FROM mem WHERE id=?').get(inferred.id).superseded_by;
  ok('S503b', 'heard 覆盖 inferred 放行并建立覆盖链',
    allowed.id > 0 && infAfter === allowed.id, { allowed: allowed.id, infAfter });

  // 事务中途 INSERT 因 CHECK 失败：必须 ROLLBACK、零新增、旧条 superseded_by 仍为 NULL
  const count2 = db.prepare('SELECT COUNT(*) n FROM mem').get().n;
  const txFail = throws(() => saveMemory(db, {
    kind: 'preference', body: '非法证据触发 CHECK 回滚', evidence: 'bogus', supersedes: heard.id,
  }, grant, T));
  const count3 = db.prepare('SELECT COUNT(*) n FROM mem').get().n;
  const heardStill = db.prepare('SELECT superseded_by FROM mem WHERE id=?').get(heard.id).superseded_by;
  ok('S503c', '覆盖事务中途 INSERT 失败时完整回滚：零新增、旧条 superseded_by 保持 NULL',
    txFail !== null && count3 === count2 && heardStill === null,
    { txFail: txFail?.message, count2, count3, heardStill });
  db.close();
}

// S504：同分/近分排序微调：heard 排在 inferred 前面
{
  const db = openDb(':memory:');
  const inf = saveMemory(db, { kind: 'event', body: '阳台薄荷需要浇水', salience: 0.7, evidence: 'inferred' }, grant, T);
  const hrd = saveMemory(db, { kind: 'event', body: '阳台薄荷需要浇水', salience: 0.7, evidence: 'heard' }, grant, T);
  const res = recallCandidates(db, { q: '阳台薄荷' }, T);
  ok('S504', '同分或分数相邻时 heard 排在 inferred 前面',
    res.items.length === 2 && res.items[0].id === hrd.id && res.items[1].id === inf.id,
    res.items.map((i) => ({ id: i.id, evidence: i.evidence, score: i.score })));
  db.close();
}

// S505：手工造 A→B→A 环检测不死循环，最多 5 步停并带 note='SUPERSEDE_CHAIN_BROKEN'
{
  const db = openDb(':memory:');
  const a = saveMemory(db, { kind: 'event', body: '环测试记忆甲：去看海', salience: 0.7 }, grant, T);
  const b = saveMemory(db, { kind: 'event', body: '环测试记忆乙：去看海', salience: 0.7 }, grant, T);
  db.prepare('UPDATE mem SET superseded_by=? WHERE id=?').run(b.id, a.id);
  db.prepare('UPDATE mem SET superseded_by=? WHERE id=?').run(a.id, b.id);

  const chain = resolveSupersedeChain(db, a.id);
  ok('S505a', 'resolveSupersedeChain 遇到 A→B→A 环最多走 5 步即停并带 SUPERSEDE_CHAIN_BROKEN',
    chain.hops === 5 && chain.note === 'SUPERSEDE_CHAIN_BROKEN' && chain.row !== null,
    { hops: chain.hops, note: chain.note, id: chain.row?.id });

  const recalled = recallCandidates(db, { q: '去看海', include_superseded: true }, T);
  ok('S505b', 'include_superseded=true 遇到环不死循环，返回条目带 note=SUPERSEDE_CHAIN_BROKEN',
    recalled.items.length === 2 && recalled.items.every((i) => i.note === 'SUPERSEDE_CHAIN_BROKEN'),
    recalled.items.map((i) => ({ id: i.id, note: i.note })));
  db.close();
}

console.log(`\n===== 结果：${pass} 通过 / ${fails.length} 失败 =====`);
if (fails.length) { for (const f of fails) console.log('  FAIL ' + f); process.exit(1); }
