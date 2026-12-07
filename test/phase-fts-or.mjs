// 阶段 F：OR 兜底（部分命中）只降级追加，不插队（F01–F05）
// 主通道是 bigram 硬 AND；这里是兜底通道的三条铁律：降级追加、门槛、不误捞。
import { openDb, setConfig } from '../src/db.mjs';
import { saveMemory, recallCandidates } from '../src/store.mjs';

let pass = 0; const fails = [];
function ok(id, name, cond, extra) {
  if (cond) { pass++; console.log(`  ✓ ${id} ${name}`); }
  else { fails.push(`${id} ${name}${extra ? ' — ' + JSON.stringify(extra) : ''}`); console.log(`  ✗ ${id} ${name}`, extra ?? ''); }
}

const CTX = { role: 'admin', grantedFields: ['kind', 'body', 'salience', 'privacy'], secondConfirmed: true };
const T = 1_700_000_000_000;

function seed(rows) {
  const db = openDb(':memory:');
  for (const r of rows) {
    const m = typeof r === 'string' ? { body: r } : r;
    saveMemory(db, { kind: 'event', salience: 0.5, ...m }, CTX);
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
  const mine = saveMemory(d4, { kind: 'event', body: '阳台的薄荷该分盆了', salience: 0.5 },
    { ...CTX, serverScope: { owner_id: 'owner-1', namespace: 'personal', persona: 'xiangchu-mem' } }).id;
  saveMemory(d4, { kind: 'event', body: '阳台的薄荷该分盆了，chat 那边也记过', salience: 0.99 },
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
    saveMemory(d5, { kind: 'event', body: `薄荷的事记了第${i}条`, salience: 0.9 }, chat);
  }
  const kept = [saveMemory(d5, { kind: 'event', body: '阳台的薄荷该分盆了', salience: 0.4 },
    { ...CTX, serverScope: { owner_id: 'owner-1', namespace: 'personal', persona: 'xiangchu-mem' } }).id,
  saveMemory(d5, { kind: 'event', body: '薄荷该换个大点的盆', salience: 0.3 },
    { ...CTX, serverScope: { owner_id: 'owner-1', namespace: 'personal', persona: 'xiangchu-mem' } }).id];
  const crowded = recallCandidates(d5, { q: '薄荷', namespace: 'personal' }, T).items;
  ok('F07', '别的 scope 挤满索引时，本 scope 的照样在前面就筛出来',
    crowded.length === 2 && crowded.map((i) => i.id).sort().join(',') === kept.sort().join(','),
    { ids: crowded.map((i) => i.id), kept });

  for (const d of [db, d2, d3, d4, d5]) d.close();
}

console.log(`\n结果：${pass} 通过 / ${fails.length} 失败`);
if (fails.length) { for (const f of fails) console.log('FAIL', f); process.exit(1); }
