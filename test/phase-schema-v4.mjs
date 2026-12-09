// 阶段 S4：0.4 schema 迁移（patch 5 → 6）、幂等、CHECK 约束、存量默认值与 auth_grant_field 重建
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDb } from '../src/db.mjs';
import { saveMemory, ingestRaw } from '../src/store.mjs';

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

console.log('[S4] patch 5 → 6 迁移与 0.4 schema 约束');

const dir = mkdtempSync(join(tmpdir(), 'zx-s4-'));
const dbPath = join(dir, 'legacy-p5.db');

try {
  // 构造真实的 patch 5 旧库副本（不含 mem 新增五列、auth_grant_field 为 patch 5 旧白名单）
  {
    const db0 = openDb(dbPath);
    saveMemory(db0, { kind: 'event', body: '旧库第一条记忆：去年秋天看过银杏', salience: 0.8 }, {
      role: 'admin', grantedFields: ['kind', 'body', 'salience'],
    }, T - 10 * 86400_000);
    saveMemory(db0, { kind: 'preference', body: '旧库第二条记忆：喝咖啡只放半勺糖', salience: 0.7 }, {
      role: 'admin', grantedFields: ['kind', 'body', 'salience'],
    }, T - 5 * 86400_000);
    ingestRaw(db0, {
      source_instance_id: 'web', source_message_id: 'p5-msg-1', session_id: 's5',
      ts: T, role: 'user', body: '旧库归档原文',
    }, T);
    db0.prepare(`INSERT INTO auth_grant (id, operator_id, device_id, method, expires_at, created_at)
      VALUES ('g-old', 'op-1', 'dev-1', 'totp', ?, ?)`).run(T + 3600_000, T);
    db0.prepare(`INSERT INTO auth_grant_field (grant_id, field) VALUES ('g-old', 'kind'), ('g-old', 'body')`).run();
    db0.close();

    // 退回到 patch 5 结构
    const raw = new DatabaseSync(dbPath);
    raw.exec('PRAGMA foreign_keys = OFF;');
    raw.exec('ALTER TABLE mem DROP COLUMN time_precision');
    raw.exec('ALTER TABLE mem DROP COLUMN evidence');
    raw.exec('ALTER TABLE mem DROP COLUMN evidence_ref');
    raw.exec('ALTER TABLE mem DROP COLUMN supersedes');
    raw.exec('ALTER TABLE mem DROP COLUMN superseded_by');
    raw.exec('DROP TABLE auth_grant_field');
    raw.exec(`CREATE TABLE auth_grant_field (
      grant_id TEXT NOT NULL REFERENCES auth_grant(id) ON DELETE CASCADE,
      field    TEXT NOT NULL CHECK (field IN (
        'kind','tier','body','privacy','sensitivity','event_at','expires_at',
        'weight','weight_source','no_decay','emotion_tags','salience',
        'no_flashback','due_at','closed_at','backfilled','anchor_month_day','context',
        'namespace'
      )),
      PRIMARY KEY (grant_id, field)
    )`);
    raw.exec(`INSERT INTO auth_grant_field (grant_id, field) VALUES ('g-old', 'kind'), ('g-old', 'body')`);
    raw.prepare("UPDATE schema_meta SET v='5' WHERE k='patch'").run();
    raw.close();
  }

  // S401：patch 5 → 6 首次迁移
  const db1 = openDb(dbPath);
  const patch1 = db1.prepare("SELECT v FROM schema_meta WHERE k='patch'").get().v;
  const ic1 = db1.prepare('PRAGMA integrity_check').all().map((r) => Object.values(r)[0]).join(';');
  const fk1 = db1.prepare('PRAGMA foreign_key_check').all();
  const snaps = readdirSync(dir).filter((f) => f.includes('.prepatch5.'));
  ok('S401', 'patch 5 → 6 迁移成功，生成快照，integrity_check 与 foreign_key_check 全过',
    patch1 === '6' && ic1 === 'ok' && fk1.length === 0 && snaps.length === 1,
    { patch1, ic1, fk1, snaps });

  // S402：老数据 COUNT(*) 不丢
  const memCount = db1.prepare('SELECT COUNT(*) n FROM mem').get().n;
  const rawCount = db1.prepare('SELECT COUNT(*) n FROM raw_message').get().n;
  const grantFieldCount = db1.prepare('SELECT COUNT(*) n FROM auth_grant_field').get().n;
  ok('S402', '迁移后老数据 mem / raw_message / auth_grant_field 行数完好不丢',
    memCount === 2 && rawCount === 1 && grantFieldCount === 2,
    { memCount, rawCount, grantFieldCount });

  // S403：存量行默认值（time_precision='unknown', evidence='heard', 其余 NULL）
  const legacyRows = db1.prepare('SELECT id, time_precision, evidence, evidence_ref, supersedes, superseded_by FROM mem ORDER BY id').all();
  ok('S403', '存量行默认 time_precision=unknown、evidence=heard、其余三列为 NULL',
    legacyRows.length === 2 && legacyRows.every((r) =>
      r.time_precision === 'unknown' && r.evidence === 'heard'
      && r.evidence_ref === null && r.supersedes === null && r.superseded_by === null),
    legacyRows);

  // S404：auth_grant_field 新旧字段授权 + ON DELETE CASCADE 保留
  db1.prepare(`INSERT INTO auth_grant (id, operator_id, device_id, method, expires_at, created_at)
    VALUES ('g-new', 'op-1', 'dev-1', 'webauthn', ?, ?)`).run(T + 3600_000, T);
  const newFields = ['time_precision', 'evidence', 'evidence_ref', 'supersedes', 'superseded_by', 'namespace'];
  for (const f of newFields) {
    db1.prepare('INSERT INTO auth_grant_field (grant_id, field) VALUES (?, ?)').run('g-new', f);
  }
  const badFieldErr = throws(() =>
    db1.prepare("INSERT INTO auth_grant_field (grant_id, field) VALUES ('g-new', 'not_a_field')").run(),
  );
  const beforeDel = db1.prepare("SELECT COUNT(*) n FROM auth_grant_field WHERE grant_id='g-new'").get().n;
  db1.prepare("DELETE FROM auth_grant WHERE id='g-new'").run();
  const afterDel = db1.prepare("SELECT COUNT(*) n FROM auth_grant_field WHERE grant_id='g-new'").get().n;
  ok('S404', 'auth_grant_field 允许新旧字段授权、拦截非法字段、且保留 ON DELETE CASCADE',
    beforeDel === newFields.length && badFieldErr !== null && afterDel === 0,
    { beforeDel, afterDel, badFieldErr: badFieldErr?.message });

  // S405：CHECK 拦非法 evidence='bogus' 与非法 time_precision
  const bogusEv = throws(() => saveMemory(db1, { kind: 'event', body: '非法证据类型', evidence: 'bogus' }, grant, T));
  const bogusTp = throws(() => saveMemory(db1, { kind: 'event', body: '非法时间精度', time_precision: 'century' }, grant, T));
  ok('S405', "CHECK 约束拦截非法 evidence='bogus' 与非法 time_precision",
    bogusEv !== null && bogusTp !== null,
    { bogusEv: bogusEv?.message, bogusTp: bogusTp?.message });

  // S406：time_precision='unknown' 时 event_at 归一为 NULL；evidence_ref 仅在 heard 时保留
  const mUnk = saveMemory(db1, {
    kind: 'event', body: '时间未知但传了 event_at',
    time_precision: 'unknown', event_at: T, evidence: 'heard', evidence_ref: 101,
  }, grant, T);
  const mInf = saveMemory(db1, {
    kind: 'event', body: '推断出来的记忆带了 ref',
    time_precision: 'day', event_at: T, evidence: 'inferred', evidence_ref: 202,
  }, grant, T);
  const rUnk = db1.prepare('SELECT time_precision, event_at, evidence, evidence_ref FROM mem WHERE id=?').get(mUnk.id);
  const rInf = db1.prepare('SELECT time_precision, event_at, evidence, evidence_ref FROM mem WHERE id=?').get(mInf.id);
  ok('S406', "time_precision='unknown' 归一 event_at=NULL；evidence_ref 仅 heard 保留",
    rUnk.event_at === null && rUnk.evidence_ref === 101
    && rInf.event_at === T && rInf.evidence_ref === null,
    { rUnk, rInf });

  db1.close();

  // S407：二次打开幂等 + integrity_check
  const db2 = openDb(dbPath);
  const patch2 = db2.prepare("SELECT v FROM schema_meta WHERE k='patch'").get().v;
  const ic2 = db2.prepare('PRAGMA integrity_check').all().map((r) => Object.values(r)[0]).join(';');
  const snapsAfter = readdirSync(dir).filter((f) => f.includes('.prepatch'));
  const memCount2 = db2.prepare('SELECT COUNT(*) n FROM mem').get().n;
  ok('S407', '二次打开幂等：patch 保持 6、不重复建快照、integrity_check=ok、行数一致',
    patch2 === '6' && ic2 === 'ok' && snapsAfter.length === 1 && memCount2 === 4,
    { patch2, ic2, snapsAfter, memCount2 });
  db2.close();
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\n===== 结果：${pass} 通过 / ${fails.length} 失败 =====`);
if (fails.length) { for (const f of fails) console.log('  FAIL ' + f); process.exit(1); }
