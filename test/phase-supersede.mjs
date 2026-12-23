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
  const a = saveMemory(db, { kind: 'event', body: '旧版本记录', salience: 0.6, evidence: 'heard' }, grant, T - 5 * 86400_000);
  const b = saveMemory(db, { kind: 'event', body: '新版本记录', salience: 0.6, evidence: 'heard', supersedes: a.id }, grant, T);
  const before = db.prepare('SELECT COUNT(*) n FROM mem').get().n;

  const eMissing = throws(() => saveMemory(db, { kind: 'event', body: '指向不存在的 id', evidence: 'heard', supersedes: 99999 }, grant, T));
  const eScope = throws(() => saveMemory(db, { kind: 'event', body: '跨 namespace 覆盖', evidence: 'heard', supersedes: b.id }, {
    ...grant,
    serverScope: { owner_id: 'owner-1', namespace: 'work', persona: 'xiangchu-mem' },
  }, T));
  const eAlready = throws(() => saveMemory(db, { kind: 'event', body: '重复覆盖已盖过的 A', evidence: 'heard', supersedes: a.id }, grant, T));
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

  // S503d：heard -> derived 与 derived -> inferred 降级拦截；derived -> heard 放行
  const derived = saveMemory(db, { kind: 'preference', body: '派生：平时少放盐', evidence: 'derived' }, grant, T - 500);
  const countBeforeDowngrade = db.prepare('SELECT COUNT(*) n FROM mem').get().n;
  const h2d = throws(() => saveMemory(db, {
    kind: 'preference', body: '派生覆盖原话', evidence: 'derived', supersedes: heard.id,
  }, grant, T));
  const d2i = throws(() => saveMemory(db, {
    kind: 'preference', body: '推断覆盖派生', evidence: 'inferred', supersedes: derived.id,
  }, grant, T));
  const countAfterDowngrade = db.prepare('SELECT COUNT(*) n FROM mem').get().n;
  const heardStillUnchanged = db.prepare('SELECT superseded_by FROM mem WHERE id=?').get(heard.id).superseded_by;
  ok('S503d', 'heard → derived 与 derived → inferred 均被单向降级拦截（SUPERSEDES_EVIDENCE_DOWNGRADE），零新增',
    h2d?.code === 'SUPERSEDES_EVIDENCE_DOWNGRADE' && d2i?.code === 'SUPERSEDES_EVIDENCE_DOWNGRADE'
    && countAfterDowngrade === countBeforeDowngrade && heardStillUnchanged === null,
    { h2d: h2d?.code, d2i: d2i?.code, countBeforeDowngrade, countAfterDowngrade, heardStillUnchanged });

  const d2h = saveMemory(db, {
    kind: 'preference', body: '原话确认：确实少放盐', evidence: 'heard', supersedes: derived.id,
  }, grant, T);
  const derivedAfter = db.prepare('SELECT superseded_by FROM mem WHERE id=?').get(derived.id).superseded_by;
  ok('S503e', 'derived → heard 放行并建立覆盖链',
    d2h.id > 0 && derivedAfter === d2h.id, { d2h: d2h.id, derivedAfter });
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
  const a = saveMemory(db, { kind: 'event', body: '环测试记忆甲：去看海', salience: 0.7, evidence: 'heard' }, grant, T);
  const b = saveMemory(db, { kind: 'event', body: '环测试记忆乙：去看海', salience: 0.7, evidence: 'heard' }, grant, T);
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

// S506：数据库级 UNIQUE mem_one_successor 防双后继分叉
{
  const db = openDb(':memory:');
  const a = saveMemory(db, { kind: 'event', body: '唯一后继根记录', evidence: 'heard' }, grant, T - 2000);
  saveMemory(db, { kind: 'event', body: '唯一后继子记录一', evidence: 'heard', supersedes: a.id }, grant, T - 1000);
  // 故意清空 a.superseded_by 绕过应用层检查，验证 SQLite UNIQUE 部分索引兜底
  db.prepare('UPDATE mem SET superseded_by = NULL WHERE id = ?').run(a.id);
  const countBefore = db.prepare('SELECT COUNT(*) n FROM mem').get().n;
  const dupErr = throws(() => saveMemory(db, { kind: 'event', body: '唯一后继子记录二', evidence: 'heard', supersedes: a.id }, grant, T));
  const countAfter = db.prepare('SELECT COUNT(*) n FROM mem').get().n;
  ok('S506', 'UNIQUE mem_one_successor 拦截双后继分叉并回滚事务',
    dupErr !== null && /UNIQUE|constraint/i.test(dupErr.message) && countAfter === countBefore,
    { err: dupErr?.message, countBefore, countAfter });
  db.close();
}

// S507：写时环检测（SUPERSEDES_CYCLE）与链深上限（SUPERSEDES_CHAIN_TOO_DEEP）
{
  const db = openDb(':memory:');
  const a = saveMemory(db, { kind: 'event', body: '写时环甲', evidence: 'heard' }, grant, T - 2000);
  const b = saveMemory(db, { kind: 'event', body: '写时环乙', evidence: 'heard' }, grant, T - 1000);
  // 构造 supersedes 环（A.supersedes = B, B.supersedes = A），且 A.superseded_by 为 NULL
  db.prepare('UPDATE mem SET supersedes = ? WHERE id = ?').run(b.id, a.id);
  db.prepare('UPDATE mem SET supersedes = ? WHERE id = ?').run(a.id, b.id);
  const beforeCycle = db.prepare('SELECT COUNT(*) n FROM mem').get().n;
  const cycErr = throws(() => saveMemory(db, { kind: 'event', body: '追加到环上', evidence: 'heard', supersedes: a.id }, grant, T));
  const afterCycle = db.prepare('SELECT COUNT(*) n FROM mem').get().n;
  ok('S507a', '写时检测到 supersedes 环直接抛 SUPERSEDES_CYCLE 且零新增',
    cycErr?.code === 'SUPERSEDES_CYCLE' && afterCycle === beforeCycle,
    { code: cycErr?.code, beforeCycle, afterCycle });
  db.close();

  // 构造长度为 1000 的覆盖链，验证第 1001 节点被 SUPERSEDES_CHAIN_TOO_DEEP 拦截
  const db2 = openDb(':memory:');
  db2.exec('BEGIN IMMEDIATE');
  const ins = db2.prepare(`
    INSERT INTO mem (owner_id, namespace, persona, kind, tier, body, body_len, fts_bigram,
                     fts_bigram_version, privacy, weight, weight_source, no_decay, salience,
                     no_flashback, backfilled, status, time_precision, evidence, supersedes,
                     created_at, updated_at)
    VALUES ('owner-1','personal','xiangchu-mem','event','archive',?,?,?,'1','normal',1.0,'default',0,0.5,0,0,'active','unknown','heard',?,?,?)
  `);
  const upd = db2.prepare('UPDATE mem SET superseded_by = ? WHERE id = ?');
  let prevId = null;
  for (let i = 1; i <= 1000; i++) {
    const body = `链节点${i}`;
    const id = Number(ins.run(body, body.length, '', prevId, T + i, T + i).lastInsertRowid);
    if (prevId !== null) upd.run(id, prevId);
    prevId = id;
  }
  db2.exec('COMMIT');
  const beforeDeep = db2.prepare('SELECT COUNT(*) n FROM mem').get().n;
  const deepErr = throws(() => saveMemory(db2, { kind: 'event', body: '超深链第1001节点', evidence: 'heard', supersedes: prevId }, grant, T + 2000));
  const afterDeep = db2.prepare('SELECT COUNT(*) n FROM mem').get().n;
  ok('S507b', '覆盖链深度达 1000 时拒绝继续追加（SUPERSEDES_CHAIN_TOO_DEEP）且零新增',
    deepErr?.code === 'SUPERSEDES_CHAIN_TOO_DEEP' && afterDeep === beforeDeep,
    { code: deepErr?.code, beforeDeep, afterDeep });
  db2.close();
}

console.log(`\n===== 结果：${pass} 通过 / ${fails.length} 失败 =====`);
if (fails.length) { for (const f of fails) console.log('  FAIL ' + f); process.exit(1); }
