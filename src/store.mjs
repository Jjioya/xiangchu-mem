import { randomUUID, createHash } from 'node:crypto';
import { bigram, ftsQuery, queryTokens, isSingleHan, likePattern, maskCredentials } from './text.mjs';
import { MemError, getPolicy, requireWritable, getConfig } from './db.mjs';

export const DEFAULT_SCOPE = Object.freeze({ owner_id: 'owner-1', namespace: 'personal', persona: 'xiangchu-mem' });
const BEHAVIOR_FIELDS = [
  'kind', 'tier', 'weight', 'no_decay', 'emotion_tags', 'salience', 'no_flashback', 'privacy',
  'evidence', 'time_precision', 'supersedes',
];
const TAG_RE = /^[\p{Script=Han}A-Za-z0-9]+$/u;
const DAY = 86400_000;
const TS_MIN = 946_684_800_000;      // 2000-01-01
const TS_MAX_AHEAD = DAY;            // 允许上游 1 天内的时钟偏差

// 打码策略版本：从 '1' 升到 '2' 的原因是**删掉了 skip_mask 旁路**、并且 meta 也过打码。
// 归档里看到 mask_policy_version < '2' 的行，说明它可能是旧策略下写进去的。
export const MASK_POLICY_VERSION = '2';

// meta 只允许白名单键、只允许标量，且字符串值一律走同一套凭据打码。
// 原先是 Object 直接 JSON.stringify 存库——调用方想塞什么就塞什么（引文、令牌、整段上下文）。
const META_ALLOW = new Set(['channel', 'client', 'tool', 'kind_hint', 'locale', 'trace_id', 'model']);
const META_MAX = 512;

export function sanitizeMeta(meta) {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return null;
  const out = {};
  for (const [k, v] of Object.entries(meta)) {
    if (!META_ALLOW.has(k) || v == null) continue;
    if (!['string', 'number', 'boolean'].includes(typeof v)) continue;
    let s = maskCredentials(String(v)).body;
    if (s.length > META_MAX) s = `${s.slice(0, META_MAX)}…`;
    out[k] = s;
  }
  return Object.keys(out).length ? JSON.stringify(out) : null;
}

export function scopeOf(x = {}) {
  return {
    owner_id: x.owner_id ?? DEFAULT_SCOPE.owner_id,
    namespace: x.namespace ?? DEFAULT_SCOPE.namespace,
    persona: x.persona ?? DEFAULT_SCOPE.persona,
  };
}

export function sha256(s) {
  return createHash('sha256').update(s, 'utf8').digest('hex');
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** SQLITE_BUSY 有限退避：并发调用不该把正常竞争报成入库失败 */
function withBusyRetry(fn, attempts = 6) {
  let last;
  for (let i = 0; i < attempts; i++) {
    try { return fn(); }
    catch (e) {
      last = e;
      if (!/SQLITE_BUSY|database is locked/i.test(String(e.message))) throw e;
      sleepSync(15 * (i + 1));
    }
  }
  throw last;
}

export function validateTs(ts, now = Date.now()) {
  if (typeof ts !== 'number' || !Number.isInteger(ts)) throw new MemError('BAD_TS', `非整数：${JSON.stringify(ts)}`);
  if (ts < TS_MIN) throw new MemError('BAD_TS', `早于 2000-01-01：${ts}`);
  if (ts > now + TS_MAX_AHEAD) throw new MemError('BAD_TS', `超前本机超过 1 天：${ts}`);
  return ts;
}

function clockFlag(ts, now) {
  if (ts > now + 60_000) return 'future';
  if (now - ts > 365 * DAY) return 'backward';
  return null;
}

export function validateEmotionTags(tags) {
  if (tags === null || tags === undefined) return null;
  let arr;
  try { arr = typeof tags === 'string' ? JSON.parse(tags) : tags; } catch { throw new MemError('BAD_EMOTION_TAGS', '不是 JSON'); }
  if (!Array.isArray(arr)) throw new MemError('BAD_EMOTION_TAGS', '不是数组');
  if (arr.length < 1 || arr.length > 5) throw new MemError('BAD_EMOTION_TAGS', '数量须 1-5');
  const seen = new Set();
  for (const t of arr) {
    if (typeof t !== 'string') throw new MemError('BAD_EMOTION_TAGS', '非字符串');
    const len = [...t].length;
    if (len < 1 || len > 8) throw new MemError('BAD_EMOTION_TAGS', `长度 ${len}`);
    if (!TAG_RE.test(t)) throw new MemError('BAD_EMOTION_TAGS', `非法字符 ${t}`);
    if (seen.has(t)) throw new MemError('BAD_EMOTION_TAGS', `重复 ${t}`);
    seen.add(t);
  }
  return JSON.stringify(arr);
}

/** weight 由服务端算；调用方传入的 weight 一律忽略 */
export function computeWeight(db, kind, tagsJson) {
  const auto = getConfig(db, 'decay.auto_weight_for_emotion');
  const isAnchor = kind === 'boundary' || kind === 'promise';
  if (isAnchor || tagsJson) return { weight: auto, weight_source: 'auto' };
  return { weight: 1.0, weight_source: 'default' };
}

export function saveMemory(db, draft, ctx = {}, now = Date.now()) {
  requireWritable(db);
  // 身份只认服务端绑定，draft 里的 owner/persona/namespace 一律覆盖
  const scope = scopeOf(ctx.serverScope ?? {});
  const granted = new Set(ctx.grantedFields ?? []);
  const provided = Object.keys(draft).filter((k) => BEHAVIOR_FIELDS.includes(k));
  const missing = provided.filter((k) => !granted.has(k));
  if (missing.length) throw new MemError('MISSING_FIELD_GRANTS', missing.join(','));

  const kind = draft.kind ?? 'event';
  const tagsJson = validateEmotionTags(draft.emotion_tags ?? null);
  const { weight, weight_source } = computeWeight(db, kind, tagsJson);
  const body = String(draft.body ?? '');
  if (!body.trim()) throw new MemError('EMPTY_BODY');
  const ts = now;
  const timePrecision = draft.time_precision ?? 'unknown';
  const eventAt = timePrecision === 'unknown' ? null : (draft.event_at ?? ts);
  const evidence = typeof draft.evidence === 'string' ? draft.evidence.trim() : '';
  if (!evidence) throw new MemError('EVIDENCE_KIND_REQUIRED', 'evidence 必填（heard / derived / inferred）');
  const evidenceRef = evidence === 'heard' ? (draft.evidence_ref ?? null) : null;
  const supersedesId = draft.supersedes ?? null;

  const insertStmt = () => db.prepare(`
    INSERT INTO mem (owner_id, namespace, persona, kind, tier, body, body_len, fts_bigram,
                     fts_bigram_version, privacy, emotion_tags, weight, weight_source, no_decay,
                     salience, no_flashback, due_at, closed_at, backfilled, anchor_month_day,
                     event_at, status, time_precision, evidence, evidence_ref, supersedes,
                     created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `).run(
    scope.owner_id, scope.namespace, scope.persona,
    kind, draft.tier ?? 'archive', body, body.length, bigram(body), '1',
    draft.privacy ?? 'normal', tagsJson, weight, weight_source, 0,
    draft.salience ?? 0.5, 0, draft.due_at ?? null, draft.closed_at ?? null,
    draft.backfilled ? 1 : 0, draft.anchor_month_day ?? null, eventAt,
    'active', timePrecision, evidence, evidenceRef, supersedesId, ts, ts,
  );

  let newId;
  if (supersedesId !== null) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const old = db.prepare(
        'SELECT id, owner_id, namespace, persona, superseded_by, evidence FROM mem WHERE id = ?',
      ).get(supersedesId);
      if (!old) throw new MemError('SUPERSEDES_TARGET_MISSING', String(supersedesId));
      if (old.owner_id !== scope.owner_id || old.namespace !== scope.namespace || old.persona !== scope.persona) {
        throw new MemError('SUPERSEDES_SCOPE_MISMATCH');
      }
      if (old.superseded_by !== null) throw new MemError('SUPERSEDES_ALREADY_SUPERSEDED', String(supersedesId));
      const oldRank = EVIDENCE_RANK[old.evidence];
      const newRank = EVIDENCE_RANK[evidence];
      if (oldRank !== undefined && newRank !== undefined && newRank > oldRank) {
        if (old.evidence === 'heard' && evidence === 'inferred') {
          throw new MemError('INFERRED_CANNOT_OVERRIDE_HEARD');
        }
        throw new MemError('SUPERSEDES_EVIDENCE_DOWNGRADE', `${old.evidence} -> ${evidence}`);
      }
      const visited = new Set();
      let curId = old.id;
      let depth = 0;
      const getParent = db.prepare('SELECT supersedes FROM mem WHERE id = ?');
      while (curId !== null) {
        if (visited.has(curId)) throw new MemError('SUPERSEDES_CYCLE', String(curId));
        visited.add(curId);
        depth += 1;
        if (depth >= MAX_SUPERSEDES_CHAIN_DEPTH) {
          throw new MemError('SUPERSEDES_CHAIN_TOO_DEEP', `depth >= ${MAX_SUPERSEDES_CHAIN_DEPTH}`);
        }
        const row = getParent.get(curId);
        curId = row?.supersedes ?? null;
      }
      const info = insertStmt();
      newId = Number(info.lastInsertRowid);
      db.prepare('UPDATE mem SET superseded_by = ?, updated_at = ? WHERE id = ?').run(newId, ts, supersedesId);
      db.exec('COMMIT');
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch { /* 已回滚 */ }
      throw e;
    }
  } else {
    const info = insertStmt();
    newId = Number(info.lastInsertRowid);
  }

  return {
    id: newId, weight, weight_source, kind, scope,
    time_precision: timePrecision, evidence, evidence_ref: evidenceRef, supersedes: supersedesId,
  };
}

export function setWeightManual(db, id, { weight, no_decay }, ctx = {}, now = Date.now()) {
  requireWritable(db);
  const scope = scopeOf(ctx.serverScope ?? {});
  const granted = new Set(ctx.grantedFields ?? []);
  if (!granted.has('weight') || !granted.has('no_decay')) throw new MemError('MISSING_FIELD_GRANTS', 'weight,no_decay');
  if (!ctx.secondConfirmed) throw new MemError('CONFIRM_REQUIRED');
  if (weight !== undefined && (weight < 0.5 || weight > 3.0)) throw new MemError('BAD_WEIGHT');
  const r = db.prepare(`UPDATE mem SET weight=COALESCE(?,weight), no_decay=COALESCE(?,no_decay),
      weight_source='manual', updated_at=?
      WHERE id=? AND owner_id=? AND namespace=? AND persona=?`)
    .run(weight ?? null, no_decay ?? null, now, id, scope.owner_id, scope.namespace, scope.persona);
  if (!r.changes) throw new MemError('NOT_FOUND', String(id));
  return db.prepare('SELECT id, weight, weight_source, no_decay FROM mem WHERE id=?').get(id);
}

// ---------------- 归档入库 ----------------

export function ingestRaw(db, msg, now = Date.now()) {
  const mode = requireWritable(db);
  const scope = scopeOf(msg);
  const srcInst = msg.source_instance_id;
  const srcId = msg.source_message_id;
  if (!srcInst || !srcId) throw new MemError('BAD_IDENTITY', 'source_instance_id/source_message_id 必填');
  const ts = validateTs(msg.ts ?? now, now);
  // "上一条"= 本会话最后写入的那条（按 id），不是历史最大值——否则一条远期时间戳会掩盖之后的回拨
  const prevTs = db.prepare(`SELECT ts FROM raw_message
    WHERE owner_id=? AND namespace=? AND persona=? AND session_id=?
    ORDER BY id DESC LIMIT 1`)
    .get(scope.owner_id, scope.namespace, scope.persona, msg.session_id ?? 's1')?.ts ?? null;
  const flag = clockFlag(ts, now) ?? (prevTs != null && ts < prevTs - 2000 ? 'backward' : null);

  // 不再接受 skip_mask：任何调用方都能靠一个布尔值把凭据原文写进归档。
  // 打码一律在入库口做，命中就留痕（masked=1 + 策略版本），不提供绕过的开关。
  const { body, masked } = maskCredentials(msg.body);
  const metaJson = sanitizeMeta(msg.meta);
  const bg = bigram(body);
  const digest = sha256(body);

  return withBusyRetry(() => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const dead = db.prepare(`SELECT 1 FROM deletion_ledger
        WHERE owner_id=? AND namespace=? AND persona=? AND source_instance_id=? AND source_message_id=?`)
        .get(scope.owner_id, scope.namespace, scope.persona, srcInst, srcId);
      if (dead) throw new MemError('SUPPRESSED_DELETED');

      const journal = db.prepare(`SELECT ingest_id FROM ingest_journal
        WHERE owner_id=? AND namespace=? AND persona=? AND source_instance_id=? AND source_message_id=?`)
        .get(scope.owner_id, scope.namespace, scope.persona, srcInst, srcId);
      const ingestId = journal?.ingest_id ?? msg.ingest_id ?? randomUUID();
      if (journal) {
        db.prepare(`UPDATE ingest_journal SET attempts = attempts + 1
          WHERE owner_id=? AND namespace=? AND persona=? AND source_instance_id=? AND source_message_id=?`)
          .run(scope.owner_id, scope.namespace, scope.persona, srcInst, srcId);
      } else {
        db.prepare(`INSERT INTO ingest_journal
          (owner_id, namespace, persona, source_instance_id, source_message_id, ingest_id, first_seen_at, attempts)
          VALUES (?,?,?,?,?,?,?,1)`)
          .run(scope.owner_id, scope.namespace, scope.persona, srcInst, srcId, ingestId, now);
      }

      const existing = db.prepare(`SELECT id, content_sha256, content_rev FROM raw_message
        WHERE owner_id=? AND namespace=? AND persona=? AND source_instance_id=? AND source_message_id=?`)
        .get(scope.owner_id, scope.namespace, scope.persona, srcInst, srcId);

      if (existing) {
        if (existing.content_sha256 === digest) {
          db.exec('COMMIT');
          return { status: 'duplicate', id: existing.id, mode, ingest_id: ingestId, ts: existing.content_rev ? undefined : undefined };
        }
        const rev = existing.content_rev + 1;
        db.prepare(`UPDATE raw_message SET body=?, body_len=?, fts_bigram=?, content_sha256=?,
                    content_rev=?, masked=?, mask_policy_version=?, meta=? WHERE id=?`)
          .run(body, body.length, bg, digest, rev, masked ? 1 : 0, MASK_POLICY_VERSION, metaJson, existing.id);
        db.exec('COMMIT');
        return { status: 'conflict', id: existing.id, content_rev: rev, mode, ingest_id: ingestId };
      }

      const info = db.prepare(`
        INSERT INTO raw_message (owner_id, namespace, persona, session_id, turn_id,
          source_instance_id, source_message_id, ingest_id, content_rev, content_sha256,
          ts, received_at, clock_flag, role, channel, body, body_len, truncated, masked,
          mask_policy_version, fts_bigram, fts_bigram_version, meta, created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      `).run(
        scope.owner_id, scope.namespace, scope.persona, msg.session_id ?? 's1', msg.turn_id ?? '',
        srcInst, srcId, ingestId, 1, digest,
        ts, now, flag, msg.role ?? 'user', msg.channel ?? null, body, body.length, 0,
        masked ? 1 : 0, MASK_POLICY_VERSION, bg, '1', metaJson, now,
      );
      db.exec('COMMIT');
      return { status: 'inserted', id: Number(info.lastInsertRowid), masked, mode, ingest_id: ingestId, ts, clock_flag: flag };
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch { /* 已回滚 */ }
      throw e;
    }
  });
}

export function importSession(db, { session_id, channel = 'fixture', messages = [], ...scopeIn }, now = Date.now()) {
  const scope = scopeOf(scopeIn);
  const srcInst = scopeIn.source_instance_id ?? 'fixture';
  const sorted = [...messages].sort((a, b) => {
    const ta = Number.isFinite(a.ts) ? a.ts : 0;
    const tb = Number.isFinite(b.ts) ? b.ts : 0;
    return (ta - tb) || String(a.source_message_id).localeCompare(String(b.source_message_id));
  });
  const out = { inserted: 0, duplicate: 0, conflict: 0, masked: 0 };
  for (const m of sorted) {
    const r = ingestRaw(db, {
      ...scope, source_instance_id: srcInst, session_id,
      source_message_id: m.source_message_id, ts: m.ts, role: m.role,
      body: m.body, channel, turn_id: m.turn_id ?? '',
    }, now);
    out[r.status] = (out[r.status] ?? 0) + 1;
    if (r.masked) out.masked++;
  }
  return out;
}

export function listSessions(db, { limit = 50, ...scopeIn } = {}) {
  const s = scopeOf(scopeIn);
  return db.prepare(`
    SELECT session_id, MIN(ts) AS started_at, MAX(ts) AS ended_at,
           COUNT(*) AS message_count, SUM(masked) AS masked_count, MIN(body) AS any_body
    FROM raw_message
    WHERE owner_id=? AND namespace=? AND persona=?
    GROUP BY session_id ORDER BY MAX(ts) DESC LIMIT ?`)
    .all(s.owner_id, s.namespace, s.persona, limit)
    .map((r) => ({
      session_id: r.session_id, started_at: r.started_at, ended_at: r.ended_at,
      message_count: r.message_count, masked_count: r.masked_count,
      preview: String(r.any_body ?? '').slice(0, 30),
    }));
}

export function getTranscript(db, { session_id, limit = 200, offset = 0, order = 'asc', ...scopeIn }) {
  const s = scopeOf(scopeIn);
  const dir = order === 'desc' ? 'DESC' : 'ASC';
  const rows = db.prepare(`
    SELECT id, ts, received_at, clock_flag, role, body, masked, content_rev, source_message_id
    FROM raw_message
    WHERE owner_id=? AND namespace=? AND persona=? AND session_id=?
    ORDER BY ts ${dir}, id ${dir} LIMIT ? OFFSET ?`)
    .all(s.owner_id, s.namespace, s.persona, session_id, limit, offset);
  const total = db.prepare(`SELECT COUNT(*) n FROM raw_message
    WHERE owner_id=? AND namespace=? AND persona=? AND session_id=?`)
    .get(s.owner_id, s.namespace, s.persona, session_id).n;
  return { session_id, total, offset, limit, messages: rows };
}

export function exportSession(db, { session_id, ...scopeIn }, ctx = {}) {
  if (!getConfig(db, 'archive.export_enabled')) throw new MemError('EXPORT_DISABLED');
  if (ctx.role !== 'admin') throw new MemError('FORBIDDEN_EXPORT');
  const s = scopeOf(scopeIn);
  const { messages } = getTranscript(db, { session_id, limit: 100000, ...s });
  return {
    session_id, exported_at: Date.now(), count: messages.length,
    messages: messages.map((m) => ({ ts: m.ts, role: m.role, body: m.body })),
  };
}

// ---------------- 归档检索（作用域强制） ----------------

function rrf(rank, k = 60) { return 1 / (k + rank); }

function partialArchiveCandidates(db, { tokens, whereSql, args, exclude }) {
  if (tokens.length < PARTIAL_MIN_TOKENS) return [];
  const expr = tokens.map((t) => `"${t.replace(/"/g, '""')}"`).join(' OR ');
  const rows = db.prepare(`SELECT m.id AS id, m.fts_bigram AS fts_bigram
    FROM raw_message m JOIN raw_message_fts_bigram f ON f.rowid = m.id
    WHERE raw_message_fts_bigram MATCH ? AND ${whereSql}
    ORDER BY rank LIMIT ${PARTIAL_SCAN_LIMIT}`)
    .all(expr, ...args);

  const out = [];
  rows.forEach((r, i) => {
    if (exclude.has(r.id)) return;
    const have = new Set(String(r.fts_bigram ?? '').split(' '));
    let matched = 0;
    for (const t of tokens) if (have.has(t)) matched++;
    if (matched < PARTIAL_MIN_TOKENS) return;
    out.push({ id: r.id, matched, rank: rrf(i + 1) });
  });
  return out.sort((a, b) => b.matched - a.matched || b.rank - a.rank || a.id - b.id);
}

export function archiveSearch(db, { q, session_id, after, before, limit = 20, offset = 0, allowedNamespaces, namespace, ...scopeIn }) {
  const s = scopeOf({ ...scopeIn, namespace });
  if (allowedNamespaces && !allowedNamespaces.includes(s.namespace)) {
    return { rows: [], fallback: null, note: 'NAMESPACE_NOT_ALLOWED' };
  }
  // 作用域条件写两遍：LIKE 分支查 raw_message 本身，用不带前缀的；
  // FTS 分支 JOIN 到 raw_message，列名得带 m. 前缀。
  const conds = (p = '') => [
    `${p}owner_id = ?`, `${p}namespace = ?`, `${p}persona = ?`,
    ...(session_id ? [`${p}session_id = ?`] : []),
    ...(after ? [`${p}ts >= ?`] : []),
    ...(before ? [`${p}ts <= ?`] : []),
  ];
  const args = [s.owner_id, s.namespace, s.persona];
  if (session_id) args.push(session_id);
  if (after) args.push(after);
  if (before) args.push(before);
  const scopeSql = conds().join(' AND ');

  if (isSingleHan(q)) {
    const likeLimit = getConfig(db, 'fts.single_char_like_limit');
    const rows = db.prepare(`SELECT id, session_id, ts, role, substr(body,1,80) AS snippet
      FROM raw_message WHERE ${scopeSql} AND body LIKE ? ESCAPE '\\'
      ORDER BY ts DESC LIMIT ?`).all(...args, likePattern(q), Math.min(limit, likeLimit));
    return { rows: rows.map((r) => ({ ...r, score: null })), fallback: 'like' };
  }
  const tokens = queryTokens(q);
  const fq = tokens.length ? ftsQuery(q) : null;
  if (!fq) return { rows: [], fallback: null, note: 'EMPTY_QUERY' };

  // 作用域用 JOIN 过滤，不写 rowid IN (子查询)：后者会逼 SQLite 每命中一行回表扫一遍，
  // 2000 条的库上单次 90~340ms，JOIN 是 1ms 以下。结果集与顺序和子查询完全一致。
  const whereSql = conds('m.').join(' AND ');
  const joined = `FROM raw_message m JOIN raw_message_fts_bigram f ON f.rowid = m.id
    WHERE raw_message_fts_bigram MATCH ? AND ${whereSql}`;
  const big = db.prepare(`SELECT m.id AS id ${joined} ORDER BY rank LIMIT 50`).all(fq, ...args);
  let tri = [];
  if (getConfig(db, 'fts.trigram_enabled')) {
    tri = db.prepare(`SELECT m.id AS id FROM raw_message m JOIN raw_message_fts f ON f.rowid = m.id
      WHERE raw_message_fts MATCH ? AND ${whereSql} ORDER BY rank LIMIT 50`)
      .all(fq, ...args);
  }

  const scores = new Map();
  big.forEach((r, i) => scores.set(r.id, (scores.get(r.id) ?? 0) + rrf(i + 1)));
  tri.forEach((r, i) => scores.set(r.id, (scores.get(r.id) ?? 0) + rrf(i + 1)));
  const ids = [...scores.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id);

  // 兜底通道只追加：offset + limit 没吃满时才去捞命中至少两个不同二字组的归档，分数压在主命中最低分之下。
  if (ids.length < offset + limit) {
    const floor = ids.length ? scores.get(ids[ids.length - 1]) : Infinity;
    const seen = new Set(ids);
    for (const p of partialArchiveCandidates(db, { tokens, whereSql, args, exclude: seen })) {
      const score = Math.min(p.rank * (p.matched / tokens.length), floor * 0.999);
      scores.set(p.id, score);
      ids.push(p.id);
    }
  }
  const pageIds = ids.slice(offset, offset + limit);
  if (!pageIds.length) return { rows: [], fallback: null };

  const ph = pageIds.map(() => '?').join(',');
  const detail = db.prepare(`SELECT id, session_id, ts, role, substr(body,1,80) AS snippet
    FROM raw_message WHERE id IN (${ph})`).all(...pageIds);
  const byId = new Map(detail.map((r) => [r.id, r]));
  return {
    rows: pageIds.map((id) => ({ ...byId.get(id), score: scores.get(id) })),
    fallback: null,
  };
}

export function groupBySession(rows) {
  const m = new Map();
  for (const r of rows) {
    if (!m.has(r.session_id)) m.set(r.session_id, []);
    m.get(r.session_id).push(r);
  }
  return [...m.entries()].map(([session_id, items]) => ({ session_id, items }));
}

// ---------------- 召回：候选 → 确认注入（两步协议） ----------------

function halfLifeDays(db, m, now) {
  if (m.no_decay === 1) return Infinity;
  switch (m.kind) {
    case 'boundary':
    case 'promise': return Infinity;
    case 'profile': return 3650;
    case 'preference': return 180;
    case 'open_loop': return m.due_at && m.due_at > now ? Infinity : 30;
    default: return getConfig(db, 'decay.event_half_life_days') * (m.weight ?? 1);
  }
}

// 兜底通道的门槛：至少命中两个不同的查询二字组。
// 只沾一个的不算——"上次体检"和"上次她说腰一直不舒服"共享的只有「上次」，
// 那是另一件事，捞上来就是编。E-201~E-205 那五道题钉的就是这条线。
const PARTIAL_MIN_TOKENS = 2;

/**
 * 部分命中兜底：查询里少了某个二字组时，别让整条归零。
 *
 * 一条 OR 查询取候选，作用域用 JOIN 过滤，再把行上的 fts_bigram 拿回来数命中数
 * ——它跟索引里的 token 是同一份（都由 bigram() 生成），不用为每个 token 再查一遍。
 * 早期版本逐 token 查 FTS，2000 条的库上单次 370ms，现在是 1ms 级。
 *
 * 返回 [{ id, matched, rank }]，按命中数降序、同数按名次降序。
 */
const PARTIAL_SCAN_LIMIT = 200;
const EVIDENCE_TIE_EPSILON = 0.01;
const EVIDENCE_RANK = Object.freeze({ heard: 0, derived: 1, inferred: 2 });
const MAX_SUPERSEDE_HOPS = 5;
const MAX_SUPERSEDES_CHAIN_DEPTH = 1000;

function compareRecallRows(a, b) {
  const diff = b.score - a.score;
  if (Math.abs(diff) <= EVIDENCE_TIE_EPSILON) {
    const ea = EVIDENCE_RANK[a.evidence] ?? 1;
    const eb = EVIDENCE_RANK[b.evidence] ?? 1;
    if (ea !== eb) return ea - eb;
  }
  return diff;
}

/** 沿 superseded_by 往回走最多 5 步，走满 5 步仍未到头即停并标记 SUPERSEDE_CHAIN_BROKEN */
export function resolveSupersedeChain(db, startId) {
  let cur = db.prepare('SELECT * FROM mem WHERE id = ?').get(startId);
  if (!cur) return { row: null, hops: 0 };
  let hops = 0;
  while (cur.superseded_by !== null && hops < MAX_SUPERSEDE_HOPS) {
    const next = db.prepare('SELECT * FROM mem WHERE id = ?').get(cur.superseded_by);
    if (!next) break;
    cur = next;
    hops += 1;
  }
  if (cur.superseded_by !== null && hops >= MAX_SUPERSEDE_HOPS) {
    return { row: cur, hops, note: 'SUPERSEDE_CHAIN_BROKEN' };
  }
  return { row: cur, hops };
}

function partialCandidates(db, { tokens, scope, exclude, includeSuperseded = false }) {
  if (tokens.length < PARTIAL_MIN_TOKENS) return [];
  const expr = tokens.map((t) => `"${t.replace(/"/g, '""')}"`).join(' OR ');
  const supCond = includeSuperseded ? '' : ' AND m.superseded_by IS NULL';
  const rows = db.prepare(`SELECT m.id AS id, m.fts_bigram AS fts_bigram
    FROM mem m JOIN mem_fts_bigram f ON f.rowid = m.id
    WHERE mem_fts_bigram MATCH ? AND m.owner_id=? AND m.namespace=? AND m.persona=? AND m.status='active'${supCond}
    ORDER BY rank LIMIT ${PARTIAL_SCAN_LIMIT}`)
    .all(expr, scope.owner_id, scope.namespace, scope.persona);

  const out = [];
  rows.forEach((r, i) => {
    if (exclude.has(r.id)) return;
    const have = new Set(String(r.fts_bigram ?? '').split(' '));
    let matched = 0;
    for (const t of tokens) if (have.has(t)) matched++;
    if (matched < PARTIAL_MIN_TOKENS) return;
    out.push({ id: r.id, matched, rank: rrf(i + 1) });
  });
  return out.sort((a, b) => b.matched - a.matched || b.rank - a.rank || a.id - b.id);
}

/** 只选候选，不动任何计数；返回的 exposure_id 用于后续确认 */
export function recallCandidates(db, { q, budget = 'chat', request_id, include_superseded = false, ...scopeIn } = {}, now = Date.now()) {
  const mode = getPolicy(db);
  if (mode === 'off') return { items: [], disabled: true, mode };
  const s = scopeOf(scopeIn);
  const capKey = { chat: 'recall.chat_max_items', serious: 'recall.serious_max_items', task: 'recall.task_max_items' }[budget];
  const maxItems = getConfig(db, capKey);
  const tokens = queryTokens(q);
  const fq = tokens.length ? ftsQuery(q) : null;
  if (!fq) return { items: [], mode };

  // 同 archiveSearch：作用域用 JOIN 过滤，不用 rowid IN (子查询)。结果集与顺序不变。
  const supCond = include_superseded ? '' : ' AND m.superseded_by IS NULL';
  const scopeCond = `m.owner_id=? AND m.namespace=? AND m.persona=? AND m.status='active'${supCond}`;
  const scopeArgs = [s.owner_id, s.namespace, s.persona];
  const big = db.prepare(`SELECT m.id AS id FROM mem m JOIN mem_fts_bigram f ON f.rowid = m.id
    WHERE mem_fts_bigram MATCH ? AND ${scopeCond} ORDER BY rank LIMIT 50`)
    .all(fq, ...scopeArgs);
  let tri = [];
  if (getConfig(db, 'fts.trigram_enabled')) {
    tri = db.prepare(`SELECT m.id AS id FROM mem m JOIN mem_fts f ON f.rowid = m.id
      WHERE mem_fts MATCH ? AND ${scopeCond} ORDER BY rank LIMIT 50`)
      .all(fq, ...scopeArgs);
  }
  const scores = new Map();
  big.forEach((r, i) => scores.set(r.id, (scores.get(r.id) ?? 0) + rrf(i + 1)));
  tri.forEach((r, i) => scores.set(r.id, (scores.get(r.id) ?? 0) + rrf(i + 1)));

  const capBoost = getConfig(db, 'decay.usage_boost_cap');
  const pick = (m, rrfScore, coverage) => {
    const hl = halfLifeDays(db, m, now);
    const ageDays = Math.max(0, (now - (m.event_at ?? m.created_at)) / DAY);
    const decay = Number.isFinite(hl) ? Math.pow(2, -ageDays / hl) : 1;
    const boost = Math.min(1 + 0.10 * Math.log1p(m.recall_count), capBoost);
    const item = {
      id: m.id, body: m.body, kind: m.kind,
      score: Number(((0.15 + 0.85 * m.salience) * decay * boost * (1 + rrfScore) * coverage).toFixed(6)),
      half_life_days: Number.isFinite(hl) ? hl : null,
      source_partial: m.source_partial === 1,
      time_precision: m.time_precision,
      evidence: m.evidence,
      evidence_ref: m.evidence_ref,
      event_at: m.event_at,
      supersedes: m.supersedes,
      superseded_by: m.superseded_by,
    };
    if (m.superseded_by !== null) {
      const chain = resolveSupersedeChain(db, m.id);
      if (chain.note) item.note = chain.note;
    }
    return item;
  };
  const load = (id) => db.prepare(`SELECT id, body, kind, salience, weight, no_decay, recall_count, event_at,
                                 created_at, privacy, status, due_at, source_partial,
                                 time_precision, evidence, evidence_ref, supersedes, superseded_by
                          FROM mem WHERE id=?`).get(id);

  // 主通道：所有二字组都在才算命中，顺序和分数跟以前一模一样
  const rows = [];
  for (const [id, rrfScore] of scores) {
    const m = load(id);
    if (!m || m.status !== 'active' || m.privacy === 'private') continue;
    if (!include_superseded && m.superseded_by !== null) continue;
    rows.push(pick(m, rrfScore, 1));
  }
  rows.sort(compareRecallRows);

  // 兜底通道只追加：主通道没吃满名额时才去捞部分命中，捞到的排在所有主命中之后。
  // 分数带覆盖率折扣，再压在主通道最低分之下——就算调用方按 score 重排也不会插队。
  if (rows.length < maxItems) {
    const floor = rows.length ? rows[rows.length - 1].score : Infinity;
    const seen = new Set(rows.map((r) => r.id));
    for (const p of partialCandidates(db, { tokens, scope: s, exclude: seen, includeSuperseded: include_superseded })) {
      const m = load(p.id);
      if (!m || m.status !== 'active' || m.privacy === 'private') continue;
      if (!include_superseded && m.superseded_by !== null) continue;
      const r = pick(m, p.rank, p.matched / tokens.length);
      r.score = Number(Math.min(r.score, floor * 0.999).toFixed(6));
      rows.push(r);
    }
  }
  if (!rows.length) return { items: [], mode };
  const items = rows.slice(0, maxItems);

  // 只读不签票：没有可消费的凭证，也就没有"用读绕过策略"
  if (mode !== 'read_write') {
    return { items, mode, exposure_id: null, request_id: null, should_speak: null };
  }

  // request_id 作用域内幂等：重放同一请求拿回同一凭证与同一候选集
  if (request_id) {
    const existed = db.prepare(`SELECT * FROM recall_exposure
      WHERE owner_id=? AND namespace=? AND persona=? AND request_id=?`)
      .get(s.owner_id, s.namespace, s.persona, request_id);
    if (existed) {
      const ids = JSON.parse(existed.ids_json);
      const again = ids.map((id) => db.prepare(
        'SELECT id, body, kind, source_partial, time_precision, evidence, evidence_ref, event_at, supersedes, superseded_by FROM mem WHERE id=?',
      ).get(id)).filter(Boolean);
      return {
        items: again.map((m) => ({ ...m, source_partial: m.source_partial === 1 })),
        mode, exposure_id: existed.exposure_id, request_id, reused: true, should_speak: null,
      };
    }
  }

  const exposure_id = randomUUID();
  const rid = request_id ?? randomUUID();
  db.prepare(`INSERT INTO recall_exposure
    (exposure_id, owner_id, namespace, persona, request_id, ids_json, created_at)
    VALUES (?,?,?,?,?,?,?)`)
    .run(exposure_id, s.owner_id, s.namespace, s.persona, rid, JSON.stringify(items.map((i) => i.id)), now);
  return { items, mode, exposure_id, request_id: rid, should_speak: null };
}

/** 只有明确"这些 id 真的进入了上下文"才记账；凭证必须属于调用方作用域 */
export function ackContext(db, { exposure_id, includedIds, ...scopeIn }, now = Date.now()) {
  const mode = requireWritable(db);
  const s = scopeOf(scopeIn);
  if (!exposure_id) throw new MemError('EXPOSURE_REQUIRED');
  if (!Array.isArray(includedIds) || includedIds.length === 0) {
    throw new MemError('INCLUDED_IDS_REQUIRED', '必须显式给出进入上下文的 id 列表');
  }
  const wanted = [...new Set(includedIds.filter((id) => Number.isInteger(id)))];

  db.exec('BEGIN IMMEDIATE');
  try {
    // 按调用方作用域查凭证：别人作用域的票在这里等同于不存在
    const exp = db.prepare(`SELECT * FROM recall_exposure
      WHERE exposure_id=? AND owner_id=? AND namespace=? AND persona=?`)
      .get(exposure_id, s.owner_id, s.namespace, s.persona);
    if (!exp) { db.exec('ROLLBACK'); throw new MemError('EXPOSURE_NOT_FOUND'); }
    if (exp.acked_at) {
      db.exec('ROLLBACK');
      return { applied: false, reason: 'ALREADY_ACKED', acked_ids: JSON.parse(exp.acked_ids ?? '[]') };
    }

    const allowed = new Set(JSON.parse(exp.ids_json));
    const want = wanted.filter((id) => allowed.has(id));
    if (!want.length) { db.exec('ROLLBACK'); throw new MemError('NO_VALID_IDS'); }

    const r = db.prepare(`UPDATE recall_exposure SET acked_at=?, acked_ids=?
      WHERE exposure_id=? AND acked_at IS NULL`).run(now, JSON.stringify(want), exposure_id);
    if (!r.changes) { db.exec('ROLLBACK'); return { applied: false, reason: 'ALREADY_ACKED' }; }

    const upd = db.prepare(`UPDATE mem SET last_recalled=?, recall_count=recall_count+1, updated_at=?
      WHERE id=? AND owner_id=? AND namespace=? AND persona=?
        AND status='active' AND privacy<>'private'`);
    let touched = 0;
    for (const id of want) touched += upd.run(now, now, id, s.owner_id, s.namespace, s.persona).changes;
    db.exec('COMMIT');
    return { applied: true, acked_ids: want, touched, mode };
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* 已回滚 */ }
    throw e;
  }
}

// ---------------- 删除闭环 ----------------

export function forgetMemory(db, id, ctx = {}) {
  requireWritable(db);
  const s = scopeOf(ctx.serverScope ?? {});
  const row = db.prepare('SELECT id FROM mem WHERE id=? AND owner_id=? AND namespace=? AND persona=?')
    .get(id, s.owner_id, s.namespace, s.persona);
  if (!row) throw new MemError('NOT_FOUND', String(id));
  db.prepare('DELETE FROM mem WHERE id=?').run(id);
  return { deleted_memory: 1, receipt: '记忆已删；原始对话仍保留在归档中，可用 forget_everywhere 处理' };
}

export function forgetEverywhere(db, { messageIds, reason = 'user-request', ...scopeIn }, ctx = {}, now = Date.now()) {
  requireWritable(db);
  if (ctx.role !== 'admin' || !ctx.secondConfirmed) throw new MemError('ADMIN_CONFIRM_REQUIRED');
  if (!Array.isArray(messageIds) || !messageIds.length) throw new MemError('EXPLICIT_LIST_REQUIRED');
  const s = scopeOf(scopeIn);
  const listHash = sha256([...messageIds].sort().join('\n'));

  const rows = db.prepare(`SELECT id, owner_id, namespace, persona, source_instance_id, source_message_id
    FROM raw_message WHERE owner_id=? AND namespace=? AND persona=?
      AND id IN (${messageIds.map(() => '?').join(',')})`)
    .all(s.owner_id, s.namespace, s.persona, ...messageIds);

  const memIds = new Set();
  for (const r of rows) {
    for (const l of db.prepare('SELECT mem_id FROM mem_source WHERE raw_message_id=?').all(r.id)) memIds.add(l.mem_id);
  }

  db.exec('BEGIN IMMEDIATE');
  let memDeleted = 0;
  try {
    for (const r of rows) {
      db.prepare(`INSERT OR IGNORE INTO deletion_ledger
        (owner_id, namespace, persona, source_instance_id, source_message_id, deleted_at, reason)
        VALUES (?,?,?,?,?,?,?)`)
        .run(r.owner_id, r.namespace, r.persona, r.source_instance_id, r.source_message_id, now, reason);
      db.prepare('DELETE FROM raw_message WHERE id=?').run(r.id);
    }
    for (const memId of memIds) {
      const left = db.prepare('SELECT COUNT(*) n FROM mem_source WHERE mem_id=?').get(memId).n;
      if (left === 0) { db.prepare('DELETE FROM mem WHERE id=?').run(memId); memDeleted++; }
      else { db.prepare('UPDATE mem SET source_partial=1 WHERE id=?').run(memId); }
    }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }

  return {
    deleted_messages: rows.length, deleted_memories: memDeleted, list_hash: listHash,
    receipt: `已删除 ${rows.length} 条原始消息、${memDeleted} 条仅由它们派生的记忆`,
  };
}
