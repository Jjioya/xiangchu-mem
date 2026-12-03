// 面向人看的一次演示：检索原始对话 → 翻抽屉 → 自唤醒（默认关）
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, getConfig } from '../src/db.mjs';
import { archiveSearch, groupBySession } from '../src/store.mjs';
import { drawerOpen, wakeDraw, drawerFlash } from '../src/flash.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const db = openDb(join(ROOT, 'data', 'xiangchu-mem.db'));
const NS = { allowedNamespaces: ['personal'] };

console.log('== 1. 找得到：搜「牙疼」 ==');
const r = archiveSearch(db, { q: '牙疼', namespace: 'personal', ...NS });
for (const row of r.rows) console.log(`  [${row.role}] ${row.snippet}  (session=${row.session_id})`);
console.log('  按会话收拢:', JSON.stringify(groupBySession(r.rows).map((g) => ({ session: g.session_id, n: g.items.length }))));

console.log('\n== 2. 膝盖 ==');
for (const row of archiveSearch(db, { q: '膝盖', namespace: 'personal', ...NS }).rows) console.log(`  ${row.snippet}`);

console.log('\n== 3. 打码检查：搜原 key 片段应当搜不到 ==');
console.log('  搜「abcdefgh」:', archiveSearch(db, { q: 'abcdefgh', namespace: 'personal', ...NS }).rows.length, '条（应为 0）');
console.log('  搜「测试」:', archiveSearch(db, { q: '测试', namespace: 'personal', ...NS }).rows.length, '条（应为 1）');

console.log('\n== 4. 翻抽屉（C 形态） ==');
const d = drawerOpen(db, { sort: 'oldest', limit: 2 });
for (const it of d.items) console.log(`  #${it.id} [${it.kind}] ${it.body}  exposure=${it.exposure_id.slice(0, 8)}…`);
console.log('  语境:', d.context);

console.log('\n== 5. 回执：只想了没说（considered） ==');
const f = drawerFlash(db, { exposure_id: d.items[0].exposure_id, outcome: 'considered' });
console.log('  ', JSON.stringify(f));
console.log('  重复回执:', JSON.stringify(drawerFlash(db, { exposure_id: d.items[0].exposure_id, outcome: 'considered' })));

console.log('\n== 6. 自唤醒（默认关 / 每日上限 1） ==');
console.log('  wake_enabled =', getConfig(db, 'flashback.wake_enabled'), ' daily_cap =', getConfig(db, 'flashback.daily_cap'));
console.log('  ', JSON.stringify(wakeDraw(db, {})));
db.close();
