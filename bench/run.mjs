#!/usr/bin/env node
// 召回评测集跑题器。每题一个临时库，跑完就删，题与题之间互不影响。
// 用法：node bench/run.mjs [hit|empty|rewrite] [--verbose]
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from '../src/db.mjs';
import { saveMemory, recallCandidates } from '../src/store.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const CTX = { role: 'admin', grantedFields: ['kind', 'tier', 'body', 'salience', 'emotion_tags', 'privacy'], secondConfirmed: true };

const args = process.argv.slice(2);
const verbose = args.includes('--verbose');
const only = args.find((a) => ['hit', 'empty', 'rewrite'].includes(a)) ?? null;

function loadCases() {
  const files = readdirSync(join(HERE, 'cases')).filter((f) => f.endsWith('.json')).sort();
  const all = [];
  for (const f of files) {
    const rows = JSON.parse(readFileSync(join(HERE, 'cases', f), 'utf8'));
    for (const c of rows) all.push(c);
  }
  return only ? all.filter((c) => c.type === only) : all;
}

function runCase(c) {
  const dir = mkdtempSync(join(tmpdir(), 'zx-bench-'));
  const db = openDb(join(dir, 'bench.db'));
  try {
    for (const body of c.db ?? []) {
      saveMemory(db, { kind: 'event', body, salience: 0.5 }, CTX);
    }
    // 作用域由库的实例强制锁定，这里不传 owner/namespace，跟宿主调用的默认路径一致
    const { items } = recallCandidates(db, { q: c.query, budget: c.budget ?? 'chat' });
    if (c.type === 'empty') {
      return { pass: items.length === 0, got: items.length, detail: items.map((i) => i.body) };
    }
    const hit = (c.expect ?? []).some((frag) => items.some((i) => i.body.includes(frag)));
    return { pass: hit, got: items.length, detail: items.map((i) => i.body) };
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

const cases = loadCases();
if (!cases.length) {
  console.log('没有题目可跑。先往 bench/cases/ 里放几个。');
  process.exit(1);
}

const stat = new Map();
for (const c of cases) {
  const r = runCase(c);
  const bump = (key) => {
    const s = stat.get(key) ?? { pass: 0, total: 0 };
    s.total += 1;
    if (r.pass) s.pass += 1;
    stat.set(key, s);
  };
  bump(c.type);
  if (c.type === 'hit') bump(`${c.type}/${c.level ?? 'basic'}`);
  const mark = r.pass ? '✓' : '✗';
  console.log(`${mark} ${c.id}  [${c.type}]  ${c.query}`);
  if (!r.pass || verbose) {
    console.log(`    ${c.note ?? ''}`);
    console.log(`    召回 ${r.got} 条${r.detail.length ? '：' + r.detail.slice(0, 3).join(' / ') : ''}`);
  }
  if (!r.pass && c.type === 'empty') console.log('    ↑ 库里没有却召回出了东西，这条线不能松');
}

console.log('');
for (const [type, s] of [...stat.entries()].sort()) {
  console.log(`${type.padEnd(8)} ${s.pass}/${s.total}`);
}

const emptyStat = stat.get('empty');
if (emptyStat && emptyStat.pass !== emptyStat.total) {
  console.log('\n负例题没过：编造比遗忘严重，这条是硬线。');
  process.exit(1);
}
console.log('\n负例题全过。其余数字照实看着就好，别拿去当广告。');
