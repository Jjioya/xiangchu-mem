-- xiangchu-mem PoC schema · v3.4 (patch 6) · 仅本地合成数据
-- 注意：PRAGMA 由 db.mjs 在事务外设置，这里只放 DDL（事务内不能改 journal_mode）

CREATE TABLE IF NOT EXISTS schema_meta (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS config (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  note  TEXT
);

CREATE TABLE IF NOT EXISTS policy (
  id   INTEGER PRIMARY KEY CHECK (id = 1),
  mode TEXT NOT NULL DEFAULT 'read_write' CHECK (mode IN ('off','read_only','read_write'))
);

CREATE TABLE IF NOT EXISTS auth_grant (
  id          TEXT PRIMARY KEY,
  operator_id TEXT NOT NULL,
  device_id   TEXT NOT NULL,
  method      TEXT NOT NULL CHECK (method IN ('totp','webauthn')),
  expires_at  INTEGER NOT NULL,
  created_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS auth_grant_field (
  grant_id TEXT NOT NULL REFERENCES auth_grant(id) ON DELETE CASCADE,
  field    TEXT NOT NULL CHECK (field IN (
    'kind','tier','body','privacy','sensitivity','event_at','expires_at',
    'weight','weight_source','no_decay','emotion_tags','salience',
    'no_flashback','due_at','closed_at','backfilled','anchor_month_day','context',
    'namespace',
    'time_precision','evidence','evidence_ref','supersedes','superseded_by'
  )),
  PRIMARY KEY (grant_id, field)
);

CREATE TABLE IF NOT EXISTS mem (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id           TEXT NOT NULL,
  namespace          TEXT NOT NULL DEFAULT 'personal',
  persona            TEXT NOT NULL,
  kind               TEXT NOT NULL CHECK (kind IN
                       ('profile','preference','event','promise','boundary','open_loop','voice')),
  tier               TEXT NOT NULL DEFAULT 'archive' CHECK (tier IN ('core','archive')),
  body               TEXT NOT NULL,
  body_len           INTEGER NOT NULL,
  fts_bigram         TEXT NOT NULL DEFAULT '',
  fts_bigram_version TEXT NOT NULL DEFAULT '1',
  privacy            TEXT NOT NULL DEFAULT 'normal' CHECK (privacy IN ('normal','private')),
  emotion_tags       TEXT,
  weight             REAL NOT NULL DEFAULT 1.0 CHECK (weight >= 0.5 AND weight <= 3.0),
  weight_source      TEXT NOT NULL DEFAULT 'default'
                     CHECK (weight_source IN ('default','auto','manual')),
  no_decay           INTEGER NOT NULL DEFAULT 0 CHECK (no_decay IN (0,1)),
  salience           REAL NOT NULL DEFAULT 0.5 CHECK (salience BETWEEN 0 AND 1),
  last_recalled      INTEGER,
  recall_count       INTEGER NOT NULL DEFAULT 0,
  last_flashed_at    INTEGER,
  flash_count        INTEGER NOT NULL DEFAULT 0,
  considered_streak  INTEGER NOT NULL DEFAULT 0,
  no_flashback       INTEGER NOT NULL DEFAULT 0 CHECK (no_flashback IN (0,1)),
  due_at             INTEGER,
  closed_at          INTEGER,
  backfilled         INTEGER NOT NULL DEFAULT 0 CHECK (backfilled IN (0,1)),
  anchor_month_day   TEXT,
  event_at           INTEGER,
  status             TEXT NOT NULL DEFAULT 'active'
                     CHECK (status IN ('active','archived','tombstone')),
  time_precision     TEXT NOT NULL DEFAULT 'unknown' CHECK (time_precision IN ('day','week','month','season','year','approx','unknown')),
  evidence           TEXT NOT NULL DEFAULT 'heard' CHECK (evidence IN ('heard','inferred','derived')),
  evidence_ref       INTEGER,
  supersedes         INTEGER REFERENCES mem(id) ON DELETE SET NULL,
  superseded_by      INTEGER REFERENCES mem(id) ON DELETE SET NULL,
  source_partial     INTEGER NOT NULL DEFAULT 0 CHECK (source_partial IN (0,1)),
  policy_version     TEXT NOT NULL DEFAULT '1',
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS mem_kind   ON mem(kind, status);
CREATE INDEX IF NOT EXISTS mem_ns     ON mem(namespace, persona, status);
CREATE UNIQUE INDEX IF NOT EXISTS mem_one_successor ON mem(supersedes) WHERE supersedes IS NOT NULL;

CREATE TABLE IF NOT EXISTS raw_message (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id            TEXT NOT NULL,
  namespace           TEXT NOT NULL DEFAULT 'personal',
  persona             TEXT NOT NULL,
  session_id          TEXT NOT NULL,
  turn_id             TEXT NOT NULL DEFAULT '',
  source_instance_id  TEXT NOT NULL,
  source_message_id   TEXT NOT NULL,
  ingest_id           TEXT NOT NULL,
  content_rev         INTEGER NOT NULL DEFAULT 1,
  content_sha256      TEXT NOT NULL,
  ts                  INTEGER NOT NULL,
  received_at         INTEGER NOT NULL,
  clock_flag          TEXT,
  role                TEXT NOT NULL CHECK (role IN ('user','assistant','system','tool')),
  channel             TEXT,
  body                TEXT NOT NULL,
  body_len            INTEGER NOT NULL,
  truncated           INTEGER NOT NULL DEFAULT 0 CHECK (truncated IN (0,1)),
  masked              INTEGER NOT NULL DEFAULT 0 CHECK (masked IN (0,1)),
  mask_policy_version TEXT NOT NULL DEFAULT '1',
  fts_bigram          TEXT NOT NULL,
  fts_bigram_version  TEXT NOT NULL DEFAULT '1',
  meta                TEXT,
  created_at          INTEGER NOT NULL,
  UNIQUE (owner_id, namespace, persona, source_instance_id, source_message_id),
  UNIQUE (ingest_id)
);

CREATE INDEX IF NOT EXISTS raw_message_session
  ON raw_message(owner_id, namespace, persona, session_id, ts, id);
CREATE INDEX IF NOT EXISTS raw_message_ts      ON raw_message(ts DESC);

-- patch 5：journal 身份范围与 raw_message 一致（owner/namespace/persona 进主键）
CREATE TABLE IF NOT EXISTS ingest_journal (
  owner_id           TEXT NOT NULL,
  namespace          TEXT NOT NULL,
  persona            TEXT NOT NULL,
  source_instance_id TEXT NOT NULL,
  source_message_id  TEXT NOT NULL,
  ingest_id          TEXT NOT NULL,
  first_seen_at      INTEGER NOT NULL,
  attempts           INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (owner_id, namespace, persona, source_instance_id, source_message_id)
);

CREATE TABLE IF NOT EXISTS mem_source (
  mem_id         INTEGER NOT NULL REFERENCES mem(id) ON DELETE CASCADE,
  raw_message_id INTEGER NOT NULL REFERENCES raw_message(id) ON DELETE CASCADE,
  created_at     INTEGER NOT NULL,
  PRIMARY KEY (mem_id, raw_message_id)
);

CREATE TABLE IF NOT EXISTS deletion_ledger (
  owner_id           TEXT NOT NULL,
  namespace          TEXT NOT NULL,
  persona            TEXT NOT NULL,
  source_instance_id TEXT NOT NULL,
  source_message_id  TEXT NOT NULL,
  deleted_at         INTEGER NOT NULL,
  reason             TEXT NOT NULL,
  PRIMARY KEY (owner_id, namespace, persona, source_instance_id, source_message_id)
);

CREATE TABLE IF NOT EXISTS flash_log (
  seq     INTEGER PRIMARY KEY AUTOINCREMENT,
  ts      INTEGER NOT NULL,
  item    INTEGER NOT NULL REFERENCES mem(id) ON DELETE CASCADE,
  trigger TEXT NOT NULL CHECK (trigger IN ('drawer','wake','topic')),
  outcome TEXT NOT NULL CHECK (outcome IN ('spoken','considered','dismissed')),
  turn_id TEXT,
  reason  TEXT
);

CREATE TABLE IF NOT EXISTS flash_exposure (
  exposure_id TEXT PRIMARY KEY,
  owner_id    TEXT NOT NULL,
  namespace   TEXT NOT NULL,
  persona     TEXT NOT NULL,
  item        INTEGER NOT NULL REFERENCES mem(id) ON DELETE CASCADE,
  trigger     TEXT NOT NULL CHECK (trigger IN ('drawer','wake')),
  issued_at   INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL,
  consumed_at INTEGER,
  outcome     TEXT
);

-- patch 5：召回候选 → 确认注入（两步协议）
CREATE TABLE IF NOT EXISTS recall_exposure (
  exposure_id TEXT PRIMARY KEY,
  owner_id    TEXT NOT NULL,
  namespace   TEXT NOT NULL,
  persona     TEXT NOT NULL,
  request_id  TEXT NOT NULL,
  ids_json    TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  acked_at    INTEGER,
  acked_ids   TEXT
);

CREATE INDEX IF NOT EXISTS recall_exposure_req
  ON recall_exposure(owner_id, namespace, persona, request_id);

CREATE TABLE IF NOT EXISTS fragment (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id         TEXT NOT NULL,
  persona          TEXT NOT NULL,
  body             TEXT NOT NULL,
  mood             TEXT,
  written_at       INTEGER NOT NULL,
  visible_to_admin INTEGER NOT NULL DEFAULT 0 CHECK (visible_to_admin IN (0,1))
);

-- ---------- FTS：派生列 + 双索引 ----------
CREATE VIRTUAL TABLE IF NOT EXISTS mem_fts USING fts5(
  body, content='mem', content_rowid='id', tokenize='trigram'
);
CREATE VIRTUAL TABLE IF NOT EXISTS mem_fts_bigram USING fts5(
  fts_bigram, content='mem', content_rowid='id', tokenize='unicode61'
);
CREATE VIRTUAL TABLE IF NOT EXISTS raw_message_fts USING fts5(
  body, content='raw_message', content_rowid='id', tokenize='trigram'
);
CREATE VIRTUAL TABLE IF NOT EXISTS raw_message_fts_bigram USING fts5(
  fts_bigram, content='raw_message', content_rowid='id', tokenize='unicode61'
);

-- ---------- 同步 trigger ----------
CREATE TRIGGER IF NOT EXISTS mem_ai AFTER INSERT ON mem BEGIN
  INSERT INTO mem_fts(rowid, body)              VALUES (new.id, new.body);
  INSERT INTO mem_fts_bigram(rowid, fts_bigram) VALUES (new.id, new.fts_bigram);
END;
CREATE TRIGGER IF NOT EXISTS mem_ad AFTER DELETE ON mem BEGIN
  INSERT INTO mem_fts(mem_fts, rowid, body)                     VALUES ('delete', old.id, old.body);
  INSERT INTO mem_fts_bigram(mem_fts_bigram, rowid, fts_bigram) VALUES ('delete', old.id, old.fts_bigram);
END;
CREATE TRIGGER IF NOT EXISTS mem_au AFTER UPDATE OF body, fts_bigram ON mem BEGIN
  INSERT INTO mem_fts(mem_fts, rowid, body)                     VALUES ('delete', old.id, old.body);
  INSERT INTO mem_fts_bigram(mem_fts_bigram, rowid, fts_bigram) VALUES ('delete', old.id, old.fts_bigram);
  INSERT INTO mem_fts(rowid, body)                              VALUES (new.id, new.body);
  INSERT INTO mem_fts_bigram(rowid, fts_bigram)                 VALUES (new.id, new.fts_bigram);
END;

CREATE TRIGGER IF NOT EXISTS raw_message_ai AFTER INSERT ON raw_message BEGIN
  INSERT INTO raw_message_fts(rowid, body)              VALUES (new.id, new.body);
  INSERT INTO raw_message_fts_bigram(rowid, fts_bigram) VALUES (new.id, new.fts_bigram);
END;
CREATE TRIGGER IF NOT EXISTS raw_message_ad AFTER DELETE ON raw_message BEGIN
  INSERT INTO raw_message_fts(raw_message_fts, rowid, body)
    VALUES ('delete', old.id, old.body);
  INSERT INTO raw_message_fts_bigram(raw_message_fts_bigram, rowid, fts_bigram)
    VALUES ('delete', old.id, old.fts_bigram);
END;
CREATE TRIGGER IF NOT EXISTS raw_message_au AFTER UPDATE OF body, fts_bigram ON raw_message BEGIN
  INSERT INTO raw_message_fts(raw_message_fts, rowid, body)
    VALUES ('delete', old.id, old.body);
  INSERT INTO raw_message_fts_bigram(raw_message_fts_bigram, rowid, fts_bigram)
    VALUES ('delete', old.id, old.fts_bigram);
  INSERT INTO raw_message_fts(rowid, body)              VALUES (new.id, new.body);
  INSERT INTO raw_message_fts_bigram(rowid, fts_bigram) VALUES (new.id, new.fts_bigram);
END;
