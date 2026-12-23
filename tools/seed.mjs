// 用合成样本建库，便于人工翻抽屉 / 验证检索。数据全部虚构。
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from '../src/db.mjs';
import { saveMemory, ingestRaw } from '../src/store.mjs';
import { verifyDerived } from '../src/verify.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const dbPath = join(ROOT, 'data', 'xiangchu-mem.db');
mkdirSync(join(ROOT, 'data'), { recursive: true });

const seed = JSON.parse(readFileSync(join(ROOT, 'fixtures', 'seed.json'), 'utf8'));
const db = openDb(dbPath);
const ctx = {
  role: 'admin',
  grantedFields: ['kind','tier','body','salience','emotion_tags','privacy','weight','no_decay','evidence'],
  secondConfirmed: true,
};

let rawInserted = 0, rawMasked = 0;
for (const m of seed.messages) {
  const r = ingestRaw(db, {
    owner_id: seed.owner_id, persona: seed.persona, namespace: 'personal',
    source_instance_id: 'fixture', source_message_id: m.source_message_id,
    session_id: m.session_id, ts: m.ts, role: m.role, body: m.body, channel: 'fixture',
  });
  if (r.status === 'inserted') rawInserted++;
  if (r.masked) rawMasked++;
}

let memInserted = 0;
for (const m of seed.memories) {
  saveMemory(db, {
    owner_id: seed.owner_id, namespace: 'personal', persona: seed.persona,
    kind: m.kind, body: m.body, salience: m.salience ?? 0.5,
    emotion_tags: m.emotion_tags ?? null, due_at: m.due_at ?? null,
    event_at: m.due_at ?? null, evidence: m.evidence ?? 'heard',
  }, ctx);
  memInserted++;
}

const v = verifyDerived(db);
console.log(JSON.stringify({
  db: dbPath, rawInserted, rawMasked, memInserted,
  verify: { ok: v.ok, l1: v.l1.every((x) => x.ok), l2: v.l2.length, l3: v.l3.length },
}, null, 2));
db.close();
