import { randomUUID } from 'node:crypto';
import { MemError, getPolicy, getConfig } from './db.mjs';
import { scopeOf } from './store.mjs';

const DAY = 86400_000;

function dayKey(ts) {
  return new Date(ts).toISOString().slice(0, 10);
}

function dailyConsumedCount(db, s, now) {
  const rows = db.prepare(`SELECT consumed_at FROM flash_exposure
    WHERE owner_id=? AND namespace=? AND persona=? AND consumed_at IS NOT NULL`)
    .all(s.owner_id, s.namespace, s.persona);
  const today = dayKey(now);
  return rows.filter((r) => dayKey(r.consumed_at) === today).length;
}

function candidates(db, s, now) {
  const cd = getConfig(db, 'flashback.cooldown_days') * DAY;
  const rows = db.prepare(`
    SELECT id, kind, salience, last_flashed_at, created_at, source_partial
    FROM mem
    WHERE owner_id=? AND namespace=? AND persona=?
      AND status='active' AND no_flashback=0 AND privacy<>'private'
      AND kind NOT IN ('boundary','promise')
  `).all(s.owner_id, s.namespace, s.persona);
  return rows.filter((r) => r.last_flashed_at == null || now - r.last_flashed_at >= cd);
}

function weightedPick(rows, n) {
  const pool = rows.map((r) => ({ r, w: Math.max(0.05, r.salience) }));
  const out = [];
  while (out.length < n && pool.length) {
    const total = pool.reduce((acc, x) => acc + x.w, 0);
    let t = Math.random() * total;
    let idx = 0;
    for (; idx < pool.length; idx++) { t -= pool[idx].w; if (t <= 0) break; }
    if (idx >= pool.length) idx = pool.length - 1;
    out.push(pool[idx].r);
    pool.splice(idx, 1);
  }
  return out;
}

/**
 * C 形态：抽屉。
 * read_only 下只读不建 exposure（否则等于用"读"绕过策略）；off 直接拒。
 */
export function drawerOpen(db, { sort = 'random', kind, limit = 1, exclude, ...scopeIn } = {}, now = Date.now()) {
  const mode = getPolicy(db);
  if (mode === 'off') throw new MemError('MODE_OFF');
  const s = scopeOf(scopeIn);

  let rows = candidates(db, s, now);
  if (exclude && exclude.size) rows = rows.filter((r) => !exclude.has(r.id));  // 签票前先剔除
  if (kind) rows = rows.filter((r) => r.kind === kind);
  if (!rows.length) return { items: [], note: '抽屉里暂时没有可以翻的旧事', mode };

  if (sort === 'recent') rows.sort((a, b) => b.created_at - a.created_at);
  else if (sort === 'oldest') rows.sort((a, b) => a.created_at - b.created_at);
  else rows = weightedPick(rows, rows.length);

  const picked = rows.slice(0, limit);
  const items = picked.map((r) => {
    const full = db.prepare('SELECT id, kind, body, emotion_tags, weight, salience, source_partial FROM mem WHERE id=?').get(r.id);
    return { ...full, source_partial: full.source_partial === 1, exposure_id: null };
  });

  if (mode === 'read_only') {
    return { items, mode, context: '（只读模式：可以翻，但不能标记说没说过）' };
  }

  const ins = db.prepare(`INSERT INTO flash_exposure
    (exposure_id, owner_id, namespace, persona, item, trigger, issued_at, expires_at)
    VALUES (?,?,?,?,?,?,?,?)`);
  for (const it of items) {
    const exposure_id = randomUUID();
    ins.run(exposure_id, s.owner_id, s.namespace, s.persona, it.id, 'drawer', now, now + DAY);
    it.exposure_id = exposure_id;
  }
  return {
    items, mode,
    context: '背景（她自己在翻旧账，不是系统提醒）：这些是旧事，只有她自然想提时才提，不要求她回应。',
  };
}

/** 回执：资格读取必须在事务内，并核验条件 UPDATE 真的改了行 */
export function drawerFlash(db, { exposure_id, outcome, ...scopeIn }, now = Date.now()) {
  const mode = getPolicy(db);
  if (mode === 'off') throw new MemError('MODE_OFF');
  if (mode === 'read_only') throw new MemError('READ_ONLY');
  if (!exposure_id) throw new MemError('EXPOSURE_REQUIRED');
  if (!['spoken', 'considered', 'dismissed'].includes(outcome)) throw new MemError('BAD_OUTCOME');
  const s = scopeOf(scopeIn);

  const step = getConfig(db, 'flashback.considered_demote_step');
  const threshold = getConfig(db, 'flashback.considered_streak_threshold');
  const action = getConfig(db, 'flashback.considered_streak_action');

  db.exec('BEGIN IMMEDIATE');
  try {
    const exp = db.prepare(`SELECT * FROM flash_exposure
      WHERE exposure_id=? AND owner_id=? AND namespace=? AND persona=?`)
      .get(exposure_id, s.owner_id, s.namespace, s.persona);
    if (!exp) { db.exec('ROLLBACK'); throw new MemError('EXPOSURE_NOT_FOUND'); }
    if (exp.consumed_at) { db.exec('ROLLBACK'); return { applied: false, reason: 'ALREADY_CONSUMED', item: exp.item }; }
    if (now > exp.expires_at) { db.exec('ROLLBACK'); return { applied: false, reason: 'EXPIRED', item: exp.item }; }

    const mem = db.prepare('SELECT * FROM mem WHERE id=?').get(exp.item);
    if (!mem) { db.exec('ROLLBACK'); return { applied: false, reason: 'ITEM_GONE' }; }

    const claim = db.prepare(`UPDATE flash_exposure SET consumed_at=?, outcome=?
      WHERE exposure_id=? AND consumed_at IS NULL`).run(now, outcome, exposure_id);
    if (!claim.changes) { db.exec('ROLLBACK'); return { applied: false, reason: 'ALREADY_CONSUMED', item: exp.item }; }

    const clamp = (v) => Math.max(0, Math.round(v * 1000) / 1000);
    let salience = mem.salience;
    let streak = mem.considered_streak;
    let lastFlashed = mem.last_flashed_at;
    let flashCount = mem.flash_count;
    let reason = null;

    if (outcome === 'spoken') {
      lastFlashed = now; flashCount += 1; streak = 0;
    } else if (outcome === 'considered') {
      streak += 1;
      if (streak >= threshold && action.includes('demote')) {
        salience = clamp(Math.max(0, salience - step));
        streak = 0;
        reason = 'streak-demote';
      }
    } else {
      salience = clamp(Math.max(0, salience - step));
      streak = 0;
    }

    db.prepare(`UPDATE mem SET salience=?, considered_streak=?, last_flashed_at=?,
                flash_count=?, updated_at=? WHERE id=?`)
      .run(salience, streak, lastFlashed, flashCount, now, mem.id);
    db.prepare('INSERT INTO flash_log (ts, item, trigger, outcome, reason) VALUES (?,?,?,?,?)')
      .run(now, mem.id, exp.trigger, outcome, reason);
    db.exec('COMMIT');
    return { applied: true, item: mem.id, salience, considered_streak: streak, notified: false };
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* 已回滚 */ }
    throw e;
  }
}

/** A 形态：自唤醒。off/read_only 一律拒，否则只读等于绕过每日上限 */
export function wakeDraw(db, { limit = 1, ...scopeIn } = {}, now = Date.now()) {
  const mode = getPolicy(db);
  if (mode === 'off') throw new MemError('MODE_OFF');
  if (mode === 'read_only') throw new MemError('READ_ONLY');
  if (!getConfig(db, 'flashback.wake_enabled')) return { items: [], skipped: 'DISABLED' };
  const s = scopeOf(scopeIn);

  const cap = getConfig(db, 'flashback.daily_cap');
  const used = dailyConsumedCount(db, s, now);
  if (used >= cap) return { items: [], skipped: 'DAILY_CAP' };

  const tonight = db.prepare(`SELECT item FROM flash_exposure
    WHERE owner_id=? AND namespace=? AND persona=? AND issued_at >= ?`)
    .all(s.owner_id, s.namespace, s.persona, now - DAY).map((r) => r.item);

  const rows = candidates(db, s, now).filter((r) => !tonight.includes(r.id));
  if (!rows.length) return { items: [], skipped: 'NO_CANDIDATE' };

  const picked = weightedPick(rows, Math.min(limit, cap - used));
  const ins = db.prepare(`INSERT INTO flash_exposure
    (exposure_id, owner_id, namespace, persona, item, trigger, issued_at, expires_at)
    VALUES (?,?,?,?,?,?,?,?)`);
  const items = picked.map((r) => {
    const exposure_id = randomUUID();
    ins.run(exposure_id, s.owner_id, s.namespace, s.persona, r.id, 'wake', now, now + DAY);
    const full = db.prepare('SELECT id, kind, body, weight, salience, source_partial FROM mem WHERE id=?').get(r.id);
    return { ...full, source_partial: full.source_partial === 1, exposure_id };
  });
  return { items, should_speak: null, note: '要不要提由你决定；今天不想提也算正常。' };
}
