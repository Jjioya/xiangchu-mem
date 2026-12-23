import { DatabaseSync } from 'node:sqlite';
import { readFileSync, copyFileSync, existsSync, unlinkSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

export const EXPECTED = { schema_version: 'xiangchu-mem-v3', patch: '6' };
const HERE = dirname(fileURLToPath(import.meta.url));

export const CONFIG_SPEC = {
  'flashback.wake_enabled': { type: 'bool', def: false },
  'flashback.daily_cap': { type: 'int', def: 1, min: 0, max: 10 },
  'flashback.cooldown_days': { type: 'int', def: 14, min: 0, max: 365 },
  'flashback.curve': { type: 'enum', def: 'salience_random', values: ['salience_random', 'nostalgia'] },
  'flashback.nostalgia_peak_days': { type: 'int', def: 120, min: 1, max: 3650 },
  'flashback.nostalgia_sigma_days': { type: 'int', def: 120, min: 1, max: 3650 },
  'flashback.same_night_dedup': { type: 'bool', def: true },
  'flashback.considered_streak_threshold': { type: 'int', def: 3, min: 1, max: 20 },
  'flashback.considered_streak_action': { type: 'enum', def: 'demote', values: ['demote', 'notify', 'demote+notify', 'off'] },
  'flashback.considered_demote_step': { type: 'num', def: 0.05, min: 0, max: 0.2 },
  'decay.weight_max': { type: 'num', def: 3.0, min: 1, max: 3, adminOnly: true },
  'decay.usage_boost_cap': { type: 'num', def: 1.25, min: 1, max: 2 },
  'decay.event_half_life_days': { type: 'int', def: 90, min: 1, max: 3650 },
  'decay.auto_weight_for_emotion': { type: 'num', def: 2.0, min: 1, max: 3, adminOnly: true },
  'recall.chat_max_items': { type: 'int', def: 5, min: 1, max: 50 },
  'recall.serious_max_items': { type: 'int', def: 8, min: 1, max: 50 },
  'recall.task_max_items': { type: 'int', def: 12, min: 1, max: 100 },
  'core.max_bytes': { type: 'int', def: 2048, min: 512, max: 8192, adminOnly: true },
  'core.max_items': { type: 'int', def: 20, min: 1, max: 100, adminOnly: true },
  'archive.retention_days': { type: 'null|int', def: null, min: 1, max: 36500, adminOnly: true },
  'archive.export_enabled': { type: 'bool', def: false, adminOnly: true },
  'archive.mask_credentials': { type: 'bool', def: true },
  'fts.bigram_enabled': { type: 'bool', def: true, adminOnly: true },
  'fts.trigram_enabled': { type: 'bool', def: true, adminOnly: true },
  'fts.single_char_like_limit': { type: 'int', def: 200, min: 1, max: 5000 },
  'voice.enabled': { type: 'bool', def: false, adminOnly: true },
};

export class MemError extends Error {
  constructor(code, detail) {
    super(detail ? `${code}: ${detail}` : code);
    this.code = code;
    this.detail = detail;
  }
}

/** 需要在新版本里补齐的列（旧库 CREATE TABLE IF NOT EXISTS 不会加列） */
const COLUMN_PATCHES = {
  raw_message: {
    received_at: 'INTEGER NOT NULL DEFAULT 0',
    clock_flag: 'TEXT',
  },
  flash_exposure: {
    owner_id: 'TEXT NOT NULL DEFAULT ""',
    namespace: 'TEXT NOT NULL DEFAULT ""',
    persona: 'TEXT NOT NULL DEFAULT ""',
  },
  mem: {
    time_precision: "TEXT NOT NULL DEFAULT 'unknown' CHECK (time_precision IN ('day','week','month','season','year','approx','unknown'))",
    evidence: "TEXT NOT NULL DEFAULT 'heard' CHECK (evidence IN ('heard','inferred','derived'))",
    evidence_ref: 'INTEGER',
    supersedes: 'INTEGER REFERENCES mem(id) ON DELETE SET NULL',
    superseded_by: 'INTEGER REFERENCES mem(id) ON DELETE SET NULL',
  },
};

export function openDb(path, opts = {}) {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA foreign_keys = ON;');

  // ---- 闸门在任何写操作之前 ----
  const prev = readMeta(db);
  if (prev.version && prev.version !== EXPECTED.schema_version) {
    db.close();
    throw new MemError('SCHEMA_VERSION_MISMATCH', `${prev.version} != ${EXPECTED.schema_version}`);
  }
  if (prev.patch == null && prev.hasTables) {
    db.close();
    throw new MemError('SCHEMA_PATCH_MISSING', '库有表但没有 patch，拒绝按最新版强行打开');
  }
  if (prev.patch != null && !Number.isInteger(prev.patch)) {
    db.close();
    throw new MemError('SCHEMA_PATCH_INVALID', String(prev.patch));
  }
  if (prev.patch != null && prev.patch > Number(EXPECTED.patch)) {
    db.close();
    throw new MemError('SCHEMA_AHEAD', `db patch ${prev.patch} > engine ${EXPECTED.patch}`);
  }

  const fileDb = path !== ':memory:';
  const needMigrate = prev.patch != null && prev.patch < Number(EXPECTED.patch);
  let snapshot = null;

  // ---- 快照必须在任何 schema 写入之前 ----
  if (needMigrate && fileDb) {
    snapshot = `${path}.prepatch${prev.patch}.${Date.now()}.bak`;
    db.exec('PRAGMA journal_mode = WAL;');
    db.prepare('VACUUM INTO ?').run(snapshot);
    const snap = new DatabaseSync(snapshot, { readOnly: true });
    const okSnap = snap.prepare('PRAGMA integrity_check').all().map((r) => Object.values(r)[0]).join(';');
    snap.close();
    if (okSnap !== 'ok') {
      db.close();
      throw new MemError('MIGRATION_SNAPSHOT_INVALID', `${okSnap}（${snapshot}）`);
    }
  }

  // ---- 建表 + 迁移 + 版本推进：单一事务，失败整库回滚 ----
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('BEGIN IMMEDIATE');
  try {
    ensureColumns(db);
    db.exec(readFileSync(join(HERE, 'schema.sql'), 'utf8'));
    if (!prev.version) initMeta(db);
    if (needMigrate) doMigrate(db, prev);
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* 已回滚 */ }
    try { db.close(); } catch { /* 已关闭 */ }
    let restored = false;
    let restoreErr = null;
    if (needMigrate && fileDb) {
      try { restoreSnapshotOrThrow(path, snapshot, prev.patch); restored = true; } catch (re) { restoreErr = re; }
    }
    const tail = restored
      ? `已从快照恢复：${snapshot}`
      : restoreErr
        ? `恢复失败（${restoreErr.code} ${restoreErr.detail ?? ''}），需人工介入，快照：${snapshot}`
        : '未执行恢复（无快照或非迁移路径；事务已回滚）';
    throw new MemError('MIGRATION_FAILED', `${e.message}；${tail}`);
  }

  // ---- 事后校验 + 收尾：迁移路径上任何异常都关闭连接并回滚快照，绝不留在"已升版"状态 ----
  try {
    if (needMigrate) {
      const post = db.prepare('PRAGMA integrity_check').all().map((r) => Object.values(r)[0]).join(';');
      if (post !== 'ok') throw new MemError('MIGRATION_POSTCHECK_FAILED', post);
    }
    seedConfig(db);
    db.prepare('INSERT OR IGNORE INTO policy (id, mode) VALUES (1, ?)').run('read_write');
    const repaired = repairJournal(db);
    if (repaired) db.prepare('INSERT OR REPLACE INTO config (key, value, note) VALUES (?,?,?)')
      .run('meta.last_journal_repair', JSON.stringify(Date.now()), `重建 ${repaired} 行`);
    // 启动派生校验也在这个边界内：它同样会在 COMMIT 之后抛错
    var verifyResult = opts.verifyOnOpen !== false ? startupVerify(db) : null;
  } catch (e) {
    try { db.close(); } catch { /* 已关闭 */ }
    let restored = false;
    let restoreErr = null;
    if (needMigrate && fileDb) {
      try { restoreSnapshotOrThrow(path, snapshot, prev.patch); restored = true; } catch (re) { restoreErr = re; }
    }
    // 只有真正恢复成功才可以说"已恢复"；无快照/非迁移路径要明说没恢复
    const tail = restored
      ? `已从快照恢复：${snapshot}`
      : restoreErr
        ? `恢复失败（${restoreErr.code} ${restoreErr.detail ?? ''}），需人工介入，快照：${snapshot}`
        : '未执行恢复（无快照或非迁移路径）；请人工核对库状态';
    throw new MemError('MIGRATION_POSTCHECK_FAILED', `${e.message}；${tail}`);
  }

  if (verifyResult) db.__verify = verifyResult;
  return db;
}

/** 恢复快照；失败必须抛错，不能"静默当作已恢复" */
function restoreSnapshotOrThrow(path, snapshot, expectedPatch) {
  if (!snapshot || !existsSync(snapshot)) {
    throw new MemError('RESTORE_SNAPSHOT_MISSING', `快照不存在：${snapshot ?? '未生成'}；库可能停在新版状态，需人工介入`);
  }
  try { copyFileSync(snapshot, path); }
  catch (e) { throw new MemError('RESTORE_COPY_FAILED', `${e.message}，快照：${snapshot}，需人工介入`); }
  // 侧文件必须清掉，否则旧 WAL 会把已回滚的内容又重放到库里
  for (const suffix of ['-wal', '-shm']) {
    const f = path + suffix;
    if (existsSync(f)) unlinkSync(f);
  }
  const check = new DatabaseSync(path, { readOnly: true });
  let got;
  try {
    got = Number(check.prepare("SELECT v FROM schema_meta WHERE k='patch'").get()?.v);
  } finally {
    check.close();
  }
  if (got !== Number(expectedPatch)) {
    throw new MemError('RESTORE_VERIFY_FAILED', `恢复后 patch=${got}，期望 ${expectedPatch}（快照：${snapshot}）`);
  }
  return true;
}

function readMeta(db) {
  let version = null, patch = null, hasTables = false;
  try {
    hasTables = db.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").get().n > 0;
    version = db.prepare("SELECT v FROM schema_meta WHERE k='schema_version'").get()?.v ?? null;
    const p = db.prepare("SELECT v FROM schema_meta WHERE k='patch'").get()?.v;
    patch = p == null ? null : (/^\d+$/.test(String(p)) ? Number(p) : NaN);
  } catch { /* 空库 / 无 meta 表 */ }
  return { version, patch, hasTables };
}

function initMeta(db) {
  const ins = db.prepare('INSERT INTO schema_meta (k, v) VALUES (?, ?)');
  ins.run('schema_version', EXPECTED.schema_version);
  ins.run('patch', EXPECTED.patch);
}

function columnsOf(db, table) {
  try { return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((r) => r.name)); }
  catch { return new Set(); }
}

/** 旧库补列 + 回填：缺哪列补哪列，并把可推导的值填上 */
function ensureColumns(db) {
  for (const [table, cols] of Object.entries(COLUMN_PATCHES)) {
    const have = columnsOf(db, table);
    if (!have.size) continue;
    for (const [col, ddl] of Object.entries(cols)) {
      if (!have.has(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddl}`);
    }
  }
  if (columnsOf(db, 'raw_message').has('received_at')) {
    db.exec('UPDATE raw_message SET received_at = created_at WHERE received_at IS NULL OR received_at = 0');
  }
  // 旧 flash_exposure 没有 scope：从对应 mem 行补齐
  if (columnsOf(db, 'flash_exposure').has('owner_id')) {
    db.exec(`UPDATE flash_exposure SET
        owner_id  = COALESCE(NULLIF(owner_id,''),  (SELECT owner_id  FROM mem WHERE mem.id = flash_exposure.item), ''),
        namespace = COALESCE(NULLIF(namespace,''), (SELECT namespace FROM mem WHERE mem.id = flash_exposure.item), ''),
        persona   = COALESCE(NULLIF(persona,''),   (SELECT persona   FROM mem WHERE mem.id = flash_exposure.item), '')
      WHERE owner_id = '' OR namespace = '' OR persona = ''`);
  }
}

function doMigrate(db, prev) {
  if (prev.patch < 5) {
    // 以 raw_message 为唯一真相重建 journal 并回填（含旧库历史行）
    db.exec('DROP TABLE IF EXISTS ingest_journal');
    db.exec(`CREATE TABLE ingest_journal (
      owner_id TEXT NOT NULL, namespace TEXT NOT NULL, persona TEXT NOT NULL,
      source_instance_id TEXT NOT NULL, source_message_id TEXT NOT NULL,
      ingest_id TEXT NOT NULL, first_seen_at INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (owner_id, namespace, persona, source_instance_id, source_message_id))`);
    const backfill = db.prepare(`
      INSERT OR IGNORE INTO ingest_journal
        (owner_id, namespace, persona, source_instance_id, source_message_id,
         ingest_id, first_seen_at, attempts)
      SELECT owner_id, namespace, persona, source_instance_id, source_message_id,
             ingest_id, created_at, 1 FROM raw_message`).run();

    const ins = db.prepare('INSERT OR REPLACE INTO config (key, value, note) VALUES (?,?,?)');
    ins.run('meta.last_migrated_from', JSON.stringify(`patch-${prev.patch}`), '上次迁移来源');
    ins.run('meta.last_migrated_at', JSON.stringify(Date.now()), '上次迁移时间');
    ins.run('meta.last_journal_backfilled', JSON.stringify(Number(backfill.changes)), '本次回填的 journal 行数');
  }
  if (prev.patch < 6) {
    db.exec(`CREATE TABLE auth_grant_field_new (
      grant_id TEXT NOT NULL REFERENCES auth_grant(id) ON DELETE CASCADE,
      field    TEXT NOT NULL CHECK (field IN (
        'kind','tier','body','privacy','sensitivity','event_at','expires_at',
        'weight','weight_source','no_decay','emotion_tags','salience',
        'no_flashback','due_at','closed_at','backfilled','anchor_month_day','context',
        'namespace',
        'time_precision','evidence','evidence_ref','supersedes','superseded_by'
      )),
      PRIMARY KEY (grant_id, field)
    )`);
    db.exec('INSERT INTO auth_grant_field_new (grant_id, field) SELECT grant_id, field FROM auth_grant_field');
    db.exec('DROP TABLE auth_grant_field');
    db.exec('ALTER TABLE auth_grant_field_new RENAME TO auth_grant_field');
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS mem_one_successor ON mem(supersedes) WHERE supersedes IS NOT NULL');
    const fkErrors = db.prepare('PRAGMA foreign_key_check').all();
    if (fkErrors.length) {
      throw new MemError('FOREIGN_KEY_CHECK_FAILED', JSON.stringify(fkErrors));
    }
  }
  db.prepare("UPDATE schema_meta SET v=? WHERE k='patch'").run(EXPECTED.patch);
}

/** patch 已是新版但 journal 与 raw 不一致 → 用 raw_message 补齐（不换身份） */
function repairJournal(db) {
  const haveJournal = columnsOf(db, 'ingest_journal').size > 0;
  if (!haveJournal) {
    db.exec(`CREATE TABLE IF NOT EXISTS ingest_journal (
      owner_id TEXT NOT NULL, namespace TEXT NOT NULL, persona TEXT NOT NULL,
      source_instance_id TEXT NOT NULL, source_message_id TEXT NOT NULL,
      ingest_id TEXT NOT NULL, first_seen_at INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (owner_id, namespace, persona, source_instance_id, source_message_id))`);
  }
  const rawCount = db.prepare('SELECT COUNT(*) n FROM raw_message').get().n;
  const jn = db.prepare('SELECT COUNT(*) n FROM ingest_journal').get().n;
  if (jn === rawCount) {
    const mismatch = db.prepare(`SELECT COUNT(*) n FROM raw_message r
      LEFT JOIN ingest_journal j
        ON j.owner_id=r.owner_id AND j.namespace=r.namespace AND j.persona=r.persona
       AND j.source_instance_id=r.source_instance_id AND j.source_message_id=r.source_message_id
      WHERE j.ingest_id IS NULL OR j.ingest_id <> r.ingest_id`).get().n;
    if (mismatch === 0) return 0;
  }
  return Number(db.prepare(`
    INSERT INTO ingest_journal
      (owner_id, namespace, persona, source_instance_id, source_message_id,
       ingest_id, first_seen_at, attempts)
    SELECT owner_id, namespace, persona, source_instance_id, source_message_id,
           ingest_id, created_at, 1 FROM raw_message
    WHERE true
    ON CONFLICT(owner_id, namespace, persona, source_instance_id, source_message_id)
    DO UPDATE SET ingest_id = excluded.ingest_id`).run().changes);
}

function startupVerify(db) {
  const out = { l1: [], l2: [], l3: [], ok: true, skipped: null };
  for (const t of ['mem_fts', 'mem_fts_bigram', 'raw_message_fts', 'raw_message_fts_bigram']) {
    try {
      db.exec(`INSERT INTO ${t}(${t}, rank) VALUES('integrity-check', 1)`);
      out.l1.push({ table: t, ok: true });
    } catch (e) {
      out.l1.push({ table: t, ok: false, error: String(e.message) });
      out.ok = false;
    }
  }
  const rows = db.prepare('SELECT COUNT(*) n FROM mem').get().n
    + db.prepare('SELECT COUNT(*) n FROM raw_message').get().n;
  if (rows > 50_000) { out.skipped = 'L2/L3 skipped: large table'; return out; }
  for (const table of ['mem', 'raw_message']) {
    const bad = db.prepare(`SELECT id, body, fts_bigram FROM ${table}`).all()
      .filter((r) => bigramOf(r.body) !== r.fts_bigram);
    if (bad.length) { out.l2.push({ table, ids: bad.map((b) => b.id) }); out.ok = false; }
  }
  // L3：抽第一条能取到两字的正文，端到端查一次
  const probe = db.prepare('SELECT id, body FROM mem ORDER BY id LIMIT 1').get();
  if (probe) {
    const han = [...probe.body].filter((c) => /[\u4e00-\u9fff]/.test(c));
    if (han.length >= 2) {
      const q = bigramOf(han[0] + han[1]);
      if (q) {
        const hit = db.prepare('SELECT rowid AS id FROM mem_fts_bigram WHERE mem_fts_bigram MATCH ? AND rowid = ?')
          .all(q, probe.id);
        out.l3.push({ id: probe.id, hit: hit.length > 0 });
        if (!hit.length) out.ok = false;
      }
    }
  }
  return out;
}

function bigramOf(s) {
  const CJK = /[\u3400-\u4dbf\u4e00-\u9fff]/u;
  const chars = [...String(s ?? '')];
  const out = [];
  let i = 0;
  while (i < chars.length) {
    if (CJK.test(chars[i])) {
      let j = i;
      while (j < chars.length && CJK.test(chars[j])) j++;
      const run = chars.slice(i, j);
      for (let k = 0; k + 1 < run.length; k++) out.push(run[k] + run[k + 1]);
      if (run.length === 1) out.push(run[0]);
      i = j;
    } else {
      let j = i;
      while (j < chars.length && !CJK.test(chars[j])) j++;
      for (const w of chars.slice(i, j).join('').split(/[^\p{L}\p{N}_]+/u)) if (w) out.push(w.toLowerCase());
      i = j;
    }
  }
  return out.join(' ');
}

function seedConfig(db) {
  const ins = db.prepare('INSERT OR IGNORE INTO config (key, value, note) VALUES (?, ?, ?)');
  for (const [k, spec] of Object.entries(CONFIG_SPEC)) {
    ins.run(k, JSON.stringify(spec.def), spec.def === null ? 'null = 永久' : '');
  }
}

export function getPolicy(db) {
  return db.prepare('SELECT mode FROM policy WHERE id=1').get().mode;
}

export function requireWritable(db) {
  const mode = getPolicy(db);
  if (mode === 'off') throw new MemError('MODE_OFF');
  if (mode === 'read_only') throw new MemError('READ_ONLY');
  return mode;
}

export function getConfig(db, key) {
  const row = db.prepare('SELECT value FROM config WHERE key = ?').get(key);
  if (!row) throw new MemError('UNKNOWN_CONFIG_KEY', key);
  return JSON.parse(row.value);
}

export function setConfig(db, key, value, ctx = {}) {
  const spec = CONFIG_SPEC[key];
  if (!spec) throw new MemError('UNKNOWN_CONFIG_KEY', key);
  if (spec.adminOnly && ctx.role !== 'admin') throw new MemError('FORBIDDEN_CONFIG_KEY', key);

  const bad = () => { throw new MemError('BAD_CONFIG', `${key}=${JSON.stringify(value)}`); };
  if (spec.type === 'bool') { if (typeof value !== 'boolean') bad(); }
  else if (spec.type === 'int') { if (!Number.isInteger(value)) bad(); if (value < spec.min || value > spec.max) bad(); }
  else if (spec.type === 'num') { if (typeof value !== 'number' || !Number.isFinite(value)) bad(); if (value < spec.min || value > spec.max) bad(); }
  else if (spec.type === 'enum') { if (!spec.values.includes(value)) bad(); }
  else if (spec.type === 'null|int') { if (value !== null && (!Number.isInteger(value) || value < spec.min || value > spec.max)) bad(); }

  db.prepare('UPDATE config SET value = ? WHERE key = ?').run(JSON.stringify(value), key);
  return value;
}
