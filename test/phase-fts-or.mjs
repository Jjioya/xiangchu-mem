// 阶段 F：OR 兜底（部分命中）只降级追加，不插队（F01–F05）
// 主通道是 bigram 硬 AND；这里是兜底通道的三条铁律：降级追加、门槛、不误捞。
import { openDb, setConfig } from '../src/db.mjs';
import { saveMemory, recallCandidates, ingestRaw, archiveSearch } from '../src/store.mjs';

let pass = 0; const fails = [];
function ok(id, name, cond, extra) {
  if (cond) { pass++; console.log(`  ✓ ${id} ${name}`); }
  else { fails.push(`${id} ${name}${extra ? ' — ' + JSON.stringify(extra) : ''}`); console.log(`  ✗ ${id} ${name}`, extra ?? ''); }
}

const CTX = { role: 'admin', grantedFields: ['kind', 'body', 'salience', 'privacy', 'evidence'], secondConfirmed: true };
const T = 1_700_000_000_000;

function seed(rows) {
  const db = openDb(':memory:');
  for (const r of rows) {
    const m = typeof r === 'string' ? { body: r } : r;
    saveMemory(db, { kind: 'event', salience: 0.5, evidence: 'heard', ...m }, CTX);
  }
  return db;
}

console.log('[F] OR 兜底');

// 查询「薄荷分盆」切出 薄荷 / 荷分 / 分盆 三组。
// 正文里连写「薄荷分盆」的那条三组全中（主通道）；只写「薄荷…分盆」的那条中两组（兜底）。
// 故意把兜底那条的 salience 抬到 0.95：光按分数排它会窜到第一，靠追加上限才压得住。
{
  const db = seed([
    { body: '阳台的薄荷该分盆了', salience: 0.95 },
    '分盆那天风很大，薄荷分盆是春天的事',
    '楼下那棵树今年结果特别密',
  ]);
  const full = db.prepare("SELECT id FROM mem WHERE body LIKE '分盆那天%'").get().id;
  const partial = db.prepare("SELECT id FROM mem WHERE body LIKE '阳台的薄荷%'").get().id;
  const { items } = recallCandidates(db, { q: '薄荷分盆' }, T);
  const ids = items.map((i) => i.id);
  const byId = new Map(items.map((i) => [i.id, i]));

  ok('F01', '主通道命中排第一，部分命中再显眼也只追加在后面',
    ids[0] === full && ids.includes(partial) && ids.indexOf(partial) > ids.indexOf(full),
    { ids, full, partial });

  ok('F02', '部分命中的分数压在主通道最低分之下，整列按分数看不会回升',
    byId.get(partial).score < byId.get(full).score
    && items.every((it, k) => k === 0 || it.score <= items[k - 1].score),
    { scores: items.map((i) => [i.id, i.score]) });

  // 名额吃满时兜底不参与：主通道一条就够，部分命中不能顶掉它
  setConfig(db, 'recall.chat_max_items', 1, { role: 'admin' });
  const one = recallCandidates(db, { q: '薄荷分盆' }, T);
  ok('F03', '名额吃满时只出主通道，部分命中不抢位',
    one.items.length === 1 && one.items[0].id === full,
    { items: one.items.map((i) => i.body) });

  // 只沾一个二字组的，不在兜底范围内
  const d2 = seed(['上次她说腰一直不舒服，让我记着']);
  ok('F04', '只共享一个二字组（沾虚不沾实）的不捞',
    recallCandidates(d2, { q: '上次体检' }, T).items.length === 0);

  const d3 = seed([]);
  ok('F05', '空库照样返回空，不报错',
    recallCandidates(d3, { q: '上次体检' }, T).items.length === 0);

  // 兜底那条路的作用域过滤是在 JS 里做的，得钉住：别的 namespace 的同款记录不能漏出来
  const d4 = openDb(':memory:');
  const mine = saveMemory(d4, { kind: 'event', body: '阳台的薄荷该分盆了', salience: 0.5, evidence: 'heard' },
    { ...CTX, serverScope: { owner_id: 'owner-1', namespace: 'personal', persona: 'xiangchu-mem' } }).id;
  saveMemory(d4, { kind: 'event', body: '阳台的薄荷该分盆了，chat 那边也记过', salience: 0.99, evidence: 'heard' },
    { ...CTX, serverScope: { owner_id: 'owner-1', namespace: 'chat', persona: 'xiangchu-mem' } });
  const scoped = recallCandidates(d4, { q: '薄荷分盆', namespace: 'personal' }, T).items;
  ok('F06', '兜底也只在本作用域里捞，别的 namespace 再高分也不出来',
    scoped.length === 1 && scoped[0].id === mine,
    { ids: scoped.map((i) => i.id), bodies: scoped.map((i) => i.body) });

  // 作用域得在 SQL 里先筛，不能先取一批再在 JS 里挑：别的 namespace 把索引挤满了，
  // 「先取前 50 再筛」就会返回 0 条。这条钉的是这个位置，顺带钉住 JOIN 改法没改语义。
  const d5 = openDb(':memory:');
  const chat = { ...CTX, serverScope: { owner_id: 'owner-1', namespace: 'chat', persona: 'xiangchu-mem' } };
  for (let i = 0; i < 300; i++) {
    saveMemory(d5, { kind: 'event', body: `薄荷的事记了第${i}条`, salience: 0.9, evidence: 'heard' }, chat);
  }
  const kept = [saveMemory(d5, { kind: 'event', body: '阳台的薄荷该分盆了', salience: 0.4, evidence: 'heard' },
    { ...CTX, serverScope: { owner_id: 'owner-1', namespace: 'personal', persona: 'xiangchu-mem' } }).id,
  saveMemory(d5, { kind: 'event', body: '薄荷该换个大点的盆', salience: 0.3, evidence: 'heard' },
    { ...CTX, serverScope: { owner_id: 'owner-1', namespace: 'personal', persona: 'xiangchu-mem' } }).id];
  const crowded = recallCandidates(d5, { q: '薄荷', namespace: 'personal' }, T).items;
  ok('F07', '别的 scope 挤满索引时，本 scope 的照样在前面就筛出来',
    crowded.length === 2 && crowded.map((i) => i.id).sort().join(',') === kept.sort().join(','),
    { ids: crowded.map((i) => i.id), kept });

  for (const d of [db, d2, d3, d4, d5]) d.close();
}

// 归档检索（archiveSearch）同样对齐 PARTIAL_MIN_TOKENS = 2 的 OR 兜底：
// 断了一组二字组能捞回、只沾一个不捞、别的 namespace 挤满时本 scope 照样出、兜底排在所有主命中之后。
{
  const da = openDb(':memory:');
  let seq = 0;
  const put = (body, extra = {}) => ingestRaw(da, {
    source_instance_id: 'inst-f',
    source_message_id: `msg-${++seq}`,
    session_id: 's-f',
    body,
    ...extra,
  }, T + seq * 1000).id;

  const partialId = put('阳台的薄荷该分盆了');
  const fullId = put('分盆那天风很大，薄荷分盆是春天的事');
  put('上次她说腰一直不舒服，让我记着');

  const res = archiveSearch(da, { q: '薄荷分盆', namespace: 'personal', allowedNamespaces: ['personal'] });
  const rIds = res.rows.map((r) => r.id);
  const rById = new Map(res.rows.map((r) => [r.id, r]));

  ok('F08', 'archiveSearch：断了一组二字组的查询能捞回来',
    rIds.includes(partialId) && rIds.includes(fullId),
    { rIds, partialId, fullId });

  const oneTokenOnly = archiveSearch(da, { q: '上次体检', namespace: 'personal', allowedNamespaces: ['personal'] });
  ok('F09', 'archiveSearch：只沾一个二字组的不捞',
    oneTokenOnly.rows.length === 0,
    { rows: oneTokenOnly.rows });

  ok('F10', 'archiveSearch：兜底条目排在所有主命中之后，且分数压在主命中最低分之下',
    rIds[0] === fullId
    && rIds.indexOf(partialId) > rIds.indexOf(fullId)
    && rById.get(partialId).score < rById.get(fullId).score
    && res.rows.every((r, k) => k === 0 || r.score <= res.rows[k - 1].score),
    { scores: res.rows.map((r) => [r.id, r.score]) });

  const capped = archiveSearch(da, { q: '薄荷分盆', namespace: 'personal', allowedNamespaces: ['personal'], limit: 1 });
  ok('F11', 'archiveSearch：offset + limit 吃满时不触发兜底、不挤掉已有结果',
    capped.rows.length === 1 && capped.rows[0].id === fullId,
    { rows: capped.rows });

  const da2 = openDb(':memory:');
  for (let i = 0; i < 300; i++) {
    ingestRaw(da2, {
      source_instance_id: 'inst-f',
      source_message_id: `chat-${i}`,
      session_id: 's-chat',
      namespace: 'chat',
      body: `阳台的薄荷该分盆了，chat 第${i}条`,
    }, T + i * 1000);
  }
  const keptId = ingestRaw(da2, {
    source_instance_id: 'inst-f',
    source_message_id: 'mine-1',
    session_id: 's-mine',
    namespace: 'personal',
    body: '阳台的薄荷该分盆了',
  }, T + 400_000).id;
  const crowded = archiveSearch(da2, { q: '薄荷分盆', namespace: 'personal', allowedNamespaces: ['personal'] });
  ok('F12', 'archiveSearch：别的 namespace 把索引挤满时，本 scope 兜底条目照样得出来',
    crowded.rows.length === 1 && crowded.rows[0].id === keptId,
    { ids: crowded.rows.map((r) => r.id), keptId });

  for (const d of [da, da2]) d.close();
}

console.log(`\n结果：${pass} 通过 / ${fails.length} 失败`);
if (fails.length) { for (const f of fails) console.log('FAIL', f); process.exit(1); }
