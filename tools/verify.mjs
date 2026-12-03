// 对一个真实库跑三层派生校验；退出码 1 表示有问题
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { verifyDerived } from '../src/verify.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const dbPath = process.argv[2] ?? join(ROOT, 'data', 'xiangchu-mem.db');
const db = new DatabaseSync(dbPath);
const r = verifyDerived(db);
console.log(JSON.stringify(r, null, 2));
db.close();
process.exit(r.ok ? 0 : 1);
