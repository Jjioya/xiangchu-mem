import { bigram, ftsQuery } from './text.mjs';

const FTS = [
  ['mem', 'mem_fts', 'body'],
  ['mem', 'mem_fts_bigram', 'fts_bigram'],
  ['raw_message', 'raw_message_fts', 'body'],
  ['raw_message', 'raw_message_fts_bigram', 'fts_bigram'],
];

/** L1：FTS 结构完整性（注意：抓不到"正文改了但派生列没重算"） */
export function integrityCheck(db) {
  const out = [];
  for (const [, table] of FTS) {
    try {
      db.exec(`INSERT INTO ${table}(${table}, rank) VALUES('integrity-check', 1)`);
      out.push({ table, ok: true });
    } catch (e) {
      out.push({ table, ok: false, error: String(e.message) });
    }
  }
  return out;
}

/** L2：派生比对 —— bigram(body) 必须等于 fts_bigram */
export function derivedMismatches(db) {
  const out = [];
  for (const table of ['mem', 'raw_message']) {
    const rows = db.prepare(`SELECT id, body, fts_bigram FROM ${table}`).all();
    for (const r of rows) {
      if (bigram(r.body) !== r.fts_bigram) out.push({ table, id: r.id });
    }
  }
  return out;
}

/** L3：端到端抽查 —— 从正文取两字片段检索，必须命中自己 */
export function sampleRoundTrip(db, table = 'mem', n = 5) {
  const fts = table === 'mem' ? 'mem_fts_bigram' : 'raw_message_fts_bigram';
  const col = 'fts_bigram';
  const rows = db.prepare(`SELECT id, body FROM ${table} ORDER BY id LIMIT ?`).all(n);
  const bad = [];
  for (const r of rows) {
    const chars = [...r.body].filter((c) => /[\u4e00-\u9fff]/.test(c));
    if (chars.length < 2) continue;
    const probe = chars[0] + chars[1];
    const q = ftsQuery(probe);
    if (!q) continue;
    const hit = db.prepare(`SELECT rowid AS id FROM ${fts} WHERE ${fts} MATCH ? AND rowid = ?`).all(q, r.id);
    if (!hit.length) bad.push({ table, id: r.id, probe });
  }
  return bad;
}

/** 两段修复：先修派生列，再重建索引；顺序不能反 */
export function repairDerived(db) {
  let fixed = 0;
  for (const table of ['mem', 'raw_message']) {
    const rows = db.prepare(`SELECT id, body, fts_bigram FROM ${table}`).all();
    const upd = db.prepare(`UPDATE ${table} SET body = ?, fts_bigram = ? WHERE id = ?`);
    for (const r of rows) {
      const want = bigram(r.body);
      if (want !== r.fts_bigram) { upd.run(r.body, want, r.id); fixed++; }
    }
  }
  for (const [table] of [['mem_fts'], ['mem_fts_bigram'], ['raw_message_fts'], ['raw_message_fts_bigram']]) {
    db.exec(`INSERT INTO ${table}(${table}) VALUES('rebuild')`);
  }
  return { fixed };
}

export function verifyDerived(db) {
  const l1 = integrityCheck(db);
  const l2 = derivedMismatches(db);
  const l3 = [...sampleRoundTrip(db, 'mem'), ...sampleRoundTrip(db, 'raw_message')];
  const ok = l1.every((x) => x.ok) && l2.length === 0 && l3.length === 0;
  return { ok, l1, l2, l3 };
}
