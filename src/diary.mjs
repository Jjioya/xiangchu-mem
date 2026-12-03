// 阶段 D：日记**零副本**流式扫描器
// 硬约束（全部由测试守着）：
//  1. 只读：不写日记目录里任何东西，连临时文件都不建
//  2. 流式：边读边找，命中截上下文；不把整份文件读进内存
//  3. 不落库：不写主库、不建索引、不缓存正文
//  4. 日志脱敏：只记文件数/字节/耗时，不记正文
//  5. 只打标记：命中只说「这段里有他的事」，不做语义判断、不给摘要
import { createHash } from 'node:crypto';
import { createReadStream, constants as fsConstants } from 'node:fs';
import { open, readdir, stat, mkdir, writeFile, readFile } from 'node:fs/promises';
import { join, basename, extname, relative, isAbsolute } from 'node:path';
import { getPolicy } from './db.mjs';

// 打开文件时尽量禁止跟随符号链接（Linux 有 O_NOFOLLOW；Windows 没有就退回普通打开）
const O_NOFOLLOW_FLAG = fsConstants.O_NOFOLLOW ? (fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW) : 'r';

function requireNotOff(db) {
  if (db && getPolicy(db) === 'off') {
    throw new DiaryError('MODE_OFF', '策略为 off：日记相关入口一律停用');
  }
}

export const MARKER = '这段里有他的事';
export const FORBIDDEN_NAMES = ['本子', '笔记本', 'notebook'];   // 只扫日记，绝不碰本子
export const SNIPPET_MAX = 200;
export const READ_CHUNK = 16 * 1024;                              // 流式块大小
export const DEFAULT_INDEX_THRESHOLD_MS = 2000;                   // 超这个时长才重开索引讨论

export class DiaryError extends Error {
  constructor(code, detail) {
    super(detail ? `${code}: ${detail}` : code);
    this.code = code;
    this.detail = detail;
  }
}

/** 哪些文件属于「日记」（纯路径规则，不看内容） */
function isDiaryFile(relPath) {
  const parts = relPath.split(/[\\/]/);
  if (parts.some((p) => FORBIDDEN_NAMES.some((bad) => p.includes(bad)))) return false;
  return extname(relPath).toLowerCase() === '.md';
}

async function walk(dir, base = dir, acc = { files: [], excludedNames: [], excludedExt: 0 }) {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const e of entries) {
    const full = join(dir, e.name);
    const rel = full.slice(base.length + 1).replace(/\\/g, '/');
    if (e.isDirectory()) {
      if (FORBIDDEN_NAMES.some((bad) => e.name.includes(bad))) { acc.excludedNames.push(rel); continue; }
      await walk(full, base, acc);
    } else if (e.isFile()) {
      if (!isDiaryFile(rel)) { acc.excludedExt += 1; continue; }
      acc.files.push({ path: full, rel, size: (await stat(full)).size });
    }
  }
  return acc;
}

/**
 * 扫描前先出摘要：总数、排除类别、前几条样例。
 * 默认**不列全**（一眼能点头就够）；要全量清单必须显式 full:true。
 */
export async function plan({ dir, sample = 5, full = false, db = null, now = Date.now() }) {
  if (db) requireNotOff(db);
  const { files, excludedNames, excludedExt } = await walk(dir);
  const totalBytes = files.reduce((s, f) => s + f.size, 0);
  // 每次 plan 都是一个独立版本：版本戳进摘要，所以"她看到的那一份"和"库里那条"一一对应。
  // 内容变了（哪怕只是某个文件变长）→ 新 token；旧 token 仍指向旧版本，不会被静默改写。
  const version = String(now);
  const token = scopeTokenOf(files, { root: dir, version });
  const out = {
    dir,
    version,
    total_files: files.length,
    total_bytes: totalBytes,
    // 按实测 ~40 MB/s 折算；只为给"要不要担心耗时"一个数量级，不是承诺
    estimated_ms: Math.max(1, Math.round((totalBytes / (40 * 1024 * 1024)) * 1000)),
    scope_token: token,
    sample: files.slice(0, sample).map((f) => ({ rel: f.rel, size: f.size })),
  };
  // 跳过数为 0 就不报——子目录 :ro 已从内核层挡住本子，报 0 只是走形式
  if (excludedNames.length || excludedExt) {
    out.excluded = {
      dirs: excludedNames.map((p) => ({ rel: p, reason: '本子/笔记本类目录，整枝跳过' })),
      other_files: excludedExt,
      other_reason: '非 .md 文件不扫',
    };
  }
  out.note = full ? '全量清单。' : '默认只给总数与前几条；要看全部请显式要求 full。';
  if (full) out.files = files.map((f) => ({ rel: f.rel, size: f.size }));

  // 清单登记进库（不是写文件）：scan 只认库里这条记录，磁盘上换一份同样自洽的清单无效。
  // 记录此时 approved_at 为 NULL —— 她要看到清单并点头，才有 approve 这一步。
  if (db) {
    const rec = recordScope(db, { root: dir, files, token, version, now });
    out.scope_token = rec.token;
    out.registered = true;
    out.approved = Boolean(rec.approved);
  }
  return out;
}

function scopeTokenOf(files, { root = '', version = '' } = {}) {
  // 摘要覆盖：根目录 + 每个文件的相对名与大小 + 版本戳。
  // 只摘要文件名是不够的——那样"同根同名但内容变了"会复用旧 token，
  // 而"不同根下的同名清单"会撞同一个 token。加上 root/size/version 才是"她看到的那一份"。
  const lines = files
    .map((f) => `${f.rel}\u0000${f.size ?? ''}`)
    .sort()
    .join('\n');
  return createHash('sha256')
    .update(`${root}\u0001${version}\u0001${lines}`)
    .digest('hex')
    .slice(0, 16);
}

function containsAny(line, terms) {
  // 纯字符串匹配：正则元字符不生效
  return terms.some((t) => t && line.includes(t));
}

function buildSnippet(prev, line, next) {
  const parts = [prev, line, next].filter((x) => x != null);
  let s = parts.join('\n').replace(/\s+$/u, '');
  if ([...s].length > SNIPPET_MAX) s = [...s].slice(0, SNIPPET_MAX).join('') + '…';
  return plainSnippet(s);
}

/** 片段里的 markdown 装饰只是排版，显示前抹掉；**日期文字要留着**——翻旧账靠它定位。
 *  她本人 2026-11-25 两轮要求：先去掉 `**` 和日期 → 再改回"只去 `**`，日期保留，
 *  排成「11-23 19:02 正文…」"。正文一个字不改，`line`/`offset` 也不动。 */
const RE_BOLD = /\*\*/gu;
const RE_TICK = /`/gu;
const RE_HEADING = /^\s{0,3}#{1,6}\s+/u;
const RE_DATE_ONLY = /^\s*\d{1,4}[-/.]\d{1,2}(?:[-/.]\d{1,2})?(?:\s+\d{1,2}:\d{2}(?::\d{2})?)?\s*$/u;

function plainSnippet(s) {
  const out = [];
  let pending = '';                 // 上一行是纯日期：挂到下一行开头，不丢
  for (const line0 of String(s).split('\n')) {
    const line = line0.replace(RE_BOLD, '').replace(RE_TICK, '').replace(RE_HEADING, '').trim();
    if (line === '') continue;
    if (RE_DATE_ONLY.test(line)) { pending = pending ? `${pending} ${line}` : line; continue; }
    out.push(pending ? `${pending} ${line}` : line);
    pending = '';
  }
  if (pending) out.push(pending);   // 日期落在最后一行、后面没正文：照样留着
  return out.length ? out.join('\n') : String(s);
}

/** 单文件流式扫描：只前向读、只留 1 行回看 / 1 行前瞻 */
async function scanFile(file, terms, hits, marker = MARKER) {
  const stream = createReadStream(file, { encoding: 'utf8', highWaterMark: READ_CHUNK });
  return scanStream(stream, file, terms, hits, marker);
}

/** 从任意可读流里扫；label 只用于回执里的文件标识
 *  marker：词表扫描给固定标记；她本人的实时检索传 null——系统不给她没查过的东西盖章 */
async function scanStream(stream, label, terms, hits, marker = MARKER) {
  let buf = '';
  let lineNo = 0;
  let offset = 0;
  let bytes = 0;
  let maxChunk = 0;
  let prev = null;
  let lag = null;          // 延迟一行，用于拿到"下一行"做后文

  const evaluate = (line, no, off, next) => {
    if (!containsAny(line, terms)) return;
    hits.push({
      file: label,
      line: no,
      offset: off,
      snippet: buildSnippet(prev, line, next),
      // 只有词表扫描才带标记；实时检索 marker 为 null，连这个键都不出现
      ...(marker ? { marker } : {}),
    });
  };

  for await (const chunk of stream) {
    bytes += Buffer.byteLength(chunk, 'utf8');
    maxChunk = Math.max(maxChunk, Buffer.byteLength(chunk, 'utf8'));
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).replace(/\r$/u, '');
      const start = offset;
      buf = buf.slice(idx + 1);
      offset += idx + 1;
      lineNo += 1;
      // 延迟一行：先缓存当前行，等下一行到达才能给它补"后文"
      if (lag) { evaluate(lag.line, lag.no, lag.off, line); prev = lag.line; }
      lag = { line, no: lineNo, off: start };
    }
  }
  if (buf.length) {
    lineNo += 1;
    const line = buf.replace(/\r$/u, '');
    if (lag) { evaluate(lag.line, lag.no, lag.off, line); prev = lag.line; }
    lag = { line, no: lineNo, off: offset };
  }
  if (lag) evaluate(lag.line, lag.no, lag.off, null);

  return { bytes, maxChunk };
}

/**
 * 扫描。必须显式 confirm —— 不确认就抛 CONFIRM_REQUIRED（"不默默后台跑"）。
 * 返回回执：扫了哪些文件、读了多少字节、命中几条、耗时；不含正文。
 */
/**
 * 扫描。**不遍历目录，也不相信磁盘上的清单文件**：
 * 只认库里由 plan() 记下、并经她本人 approve 的那一条（diary_scope）。
 * 这样"把磁盘上的清单换成另一份同样自洽的"完全无效——授权存在库里，不在文件里。
 */
export async function scan({ db, token, expectedRoot = null, terms, confirm = false, thresholdMs = DEFAULT_INDEX_THRESHOLD_MS, now = () => Date.now() }) {
  if (!confirm) throw new DiaryError('CONFIRM_REQUIRED', '扫描前必须先 plan() 并显式确认');
  if (!db || !token) throw new DiaryError('SCOPE_REQUIRED', '扫描必须带库内的清单 token（plan 生成、她本人 approve）');
  requireNotOff(db);
  if (!Array.isArray(terms)) throw new DiaryError('BAD_TERMS');
  const clean = terms.map((t) => String(t).trim()).filter(Boolean);

  ensureScopeTable(db);
  const row = db.prepare(`SELECT token, root, version, files_json, files_sha, created_at,
    approved_at, approved_by, approved_for, approval_quote, quote_at, initiated_by FROM diary_scope WHERE token=?`).get(token);
  if (!row) throw new DiaryError('SCOPE_UNKNOWN', `库里没有这份清单：${token}`);
  if (!row.approved_at) throw new DiaryError('SCOPE_NOT_APPROVED', '这份清单还没有她本人确认，不能扫描');

  let files;
  try { files = JSON.parse(row.files_json); } catch { throw new DiaryError('SCOPE_BAD', token); }
  if (!Array.isArray(files)) throw new DiaryError('SCOPE_BAD', token);
  // 摘要现在覆盖根、版本、每个文件的大小：任何一项对不上都说明不是她批准的那一份
  if (scopeTokenOf(files, { root: row.root, version: row.version }) !== row.token) {
    throw new DiaryError('SCOPE_TAMPERED', '库内清单与摘要不一致');
  }
  if (expectedRoot && row.root !== expectedRoot) {
    throw new DiaryError('ROOT_CHANGED', `清单根目录是 ${row.root}，当前实例是 ${expectedRoot}`);
  }

  const started = now();
  const hits = [];
  let totalBytes = 0;
  let maxChunk = 0;
  for (const entry of files) {
    const p = join(row.root, entry.rel);
    // 打开一次、用同一个句柄取 stat 与读：避免"先 stat 再按路径重开"之间被换掉（TOCTOU）
    let fh;
    try { fh = await open(p, O_NOFOLLOW_FLAG); } catch { throw new DiaryError('FILE_MISSING', `${entry.rel} 打不开（可能已不在，或不是普通文件）`); }
    try {
      const st = await fh.stat();
      if (!st.isFile()) throw new DiaryError('FILE_NOT_REGULAR', entry.rel);
      if (st.size !== entry.size) {
        throw new DiaryError('FILE_CHANGED',
          `${entry.rel} 在确认后变了：${entry.size} → ${st.size} 字节。请重新 plan() 并再次确认`);
      }
      const r = await scanStream(fh.createReadStream({ encoding: 'utf8', highWaterMark: READ_CHUNK }), entry.rel, clean, hits);
      totalBytes += r.bytes;
      maxChunk = Math.max(maxChunk, r.maxChunk);
    } finally {
      try { await fh.close(); } catch { /* 已关 */ }
    }
  }
  const durationMs = now() - started;
  return {
    receipt: {
      scanned_files: files.map((f) => f.rel),
      file_count: files.length,
      bytes_read: totalBytes,
      hit_count: hits.length,
      duration_ms: durationMs,
      max_chunk_bytes: maxChunk,
      scope_token: row.token,
      scope_created_at: row.created_at,
      // C 方案细则：回执里照旧写"运维代点"，并附她那句话的原话与时间
      approved_at: row.approved_at,
      approved_by: row.approved_by,            // 实际点的人，现阶段恒为 'ops'
      approved_for: row.approved_for,          // 用谁的身份授权，'xiangchu-mem'
      initiated_by: row.initiated_by,          // 当前恒为 'ops'（运维代点）
      approval_quote: row.approval_quote,      // 她的原话，例如"这一份，扫"
      quote_at: row.quote_at,                  // 她说这句话的时间
      // 她要看的三个数之一也放进回执，方便直接转述
      suggestIndex: durationMs > thresholdMs,
    },
    hits,
    // 超过阈值只提示"可以重开索引讨论"，绝不自动建索引
    suggestIndex: durationMs > thresholdMs,
  };
}

// ---------------- 清单的库内登记与本人确认 ----------------

export function ensureScopeTable(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS diary_scope (
    token TEXT PRIMARY KEY,
    root TEXT NOT NULL,
    version TEXT NOT NULL DEFAULT '',
    files_json TEXT NOT NULL,
    files_sha TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    approved_at INTEGER,
    approved_by TEXT,
    approved_for TEXT,
    used_at INTEGER
  )`);
  // 旧库补列（CREATE TABLE IF NOT EXISTS 不会加列）
  const cols = db.prepare('PRAGMA table_info(diary_scope)').all().map((c) => c.name);
  if (!cols.includes('version')) db.exec("ALTER TABLE diary_scope ADD COLUMN version TEXT NOT NULL DEFAULT ''");
  // C 方案细则：批准要留"她那句话"的原话与时间，并记录是谁发起的调用
  if (!cols.includes('approval_quote')) db.exec('ALTER TABLE diary_scope ADD COLUMN approval_quote TEXT');
  if (!cols.includes('quote_at')) db.exec('ALTER TABLE diary_scope ADD COLUMN quote_at INTEGER');
  if (!cols.includes('initiated_by')) db.exec("ALTER TABLE diary_scope ADD COLUMN initiated_by TEXT NOT NULL DEFAULT 'ops'");
  // approved_by = 实际点的人（现阶段恒为 ops），approved_for = 用谁的身份授权（xiangchu-mem）。
  // 两个字段分开，是为了让 approved_by 单独被摘出去时也不会变成一句假话。
  if (!cols.includes('approved_for')) db.exec('ALTER TABLE diary_scope ADD COLUMN approved_for TEXT');
}

/** 每份计划一个不可变版本：INSERT-only，同一 token 再来就是冲突，绝不就地改写 */
export function recordScope(db, { root, files, token, version, now = Date.now() }) {
  ensureScopeTable(db);
  const sha = scopeTokenOf(files, { root, version });
  if (sha !== token) throw new DiaryError('SCOPE_TOKEN_MISMATCH', 'token 与清单内容不符');
  try {
    db.prepare(`INSERT INTO diary_scope (token, root, version, files_json, files_sha, created_at, approved_at, approved_by, used_at)
      VALUES (?,?,?,?,?,?,NULL,NULL,NULL)`)
      .run(token, root, version, JSON.stringify(files), sha, now);
  } catch (e) {
    if (String(e?.message ?? '').includes('UNIQUE')) {
      // 同一毫秒同一内容：让调用方换一个版本戳重来，而不是覆盖已存在的记录
      throw new DiaryError('SCOPE_VERSION_COLLISION', '版本戳撞了，请重试 plan()');
    }
    throw e;
  }
  return { token, root, version, file_count: files.length, approved: false };
}

/** 她本人确认这份清单。
 *  C 方案细则：
 *   - `quote` 必填，存她的原话（"这一份，扫"），空话不算批准；
 *   - `quoteAt` 记她说话的时间（默认取当前时刻）；
 *   - `initiatedBy` 记**谁发起的这次调用**——当前恒为 'ops'（运维代点）；
 *   - `by` 记**实际点下确认的人**——现阶段恒为 'ops'，绝不能写成 'xiangchu-mem'：
 *     `approved_by` 这个字段名单独被摘出去时必须仍然是一句真话；
 *   - `forActor` 记**用谁的身份授权的**（xiangchu-mem），单独放在 `approved_for`。
 *   身份和动作分两格，是因为 C 方案是流程约定而不是技术隔离，库里不能留一句能被误读的假话。 */
export function approveScope(db, { token, by, forActor = null, quote, quoteAt = null, initiatedBy = 'ops', now = Date.now() }) {
  ensureScopeTable(db);
  const q = String(quote ?? '').trim();
  if (!q) throw new DiaryError('QUOTE_REQUIRED', '批准必须附她那句话的原话，不能空着');
  if (!by) throw new DiaryError('APPROVER_REQUIRED', '必须记下实际点下确认的人');
  const row = db.prepare('SELECT token FROM diary_scope WHERE token=?').get(token);
  if (!row) throw new DiaryError('SCOPE_UNKNOWN', token);
  db.prepare(`UPDATE diary_scope SET approved_at=?, approved_by=?, approved_for=?, approval_quote=?, quote_at=?, initiated_by=? WHERE token=?`)
    .run(now, by, forActor, q, quoteAt ?? now, initiatedBy, token);
  return { token, approved_at: now, approved_by: by, approved_for: forActor, approval_quote: q, quote_at: quoteAt ?? now, initiated_by: initiatedBy };
}

export function getScope(db, token) {
  ensureScopeTable(db);
  return db.prepare('SELECT * FROM diary_scope WHERE token=?').get(token) ?? null;
}

/**
 * 她自己的实时检索：允许当场遍历目录（这是她本人在场、本人发起的动作，不是"授权"）。
 * 只给 diarySearch 用；对外/对运维的扫描一律走 scan(scopeFile)。
 */
export async function liveScan({ dir, terms, db = null, thresholdMs = DEFAULT_INDEX_THRESHOLD_MS, now = () => Date.now() }) {
  requireNotOff(db);
  if (!Array.isArray(terms)) throw new DiaryError('BAD_TERMS');
  const clean = terms.map((t) => String(t).trim()).filter(Boolean);
  const started = now();
  const { files } = await walk(dir);
  const hits = [];
  let totalBytes = 0;
  let maxChunk = 0;
  for (const f of files) {
    // 她本人的实时检索：不打「这段里有他的事」标记——那是词表扫描的语义，不该借用
    const r = await scanFile(f.path, clean, hits, null);
    totalBytes += r.bytes;
    maxChunk = Math.max(maxChunk, r.maxChunk);
  }
  const durationMs = now() - started;
  return {
    receipt: {
      scanned_files: files.map((f) => f.rel),
      file_count: files.length,
      bytes_read: totalBytes,
      hit_count: hits.length,
      duration_ms: durationMs,
      max_chunk_bytes: maxChunk,
      mode: 'live',
    },
    hits,
    suggestIndex: durationMs > thresholdMs,
  };
}

/** 她自己的检索入口：只允许本人实例调用；返回片段 + 位置，无摘要 */
export async function diarySearch({ dir, q, ctx, db = null, confirm = true, thresholdMs }) {
  requireNotOff(db);
  if (ctx?.actor !== 'xiangchu-mem') throw new DiaryError('FORBIDDEN', '只有本人实例可以检索日记');
  const term = String(q ?? '').trim();
  if (!term) throw new DiaryError('EMPTY_QUERY');
  const r = await liveScan({ dir, terms: [term], db, thresholdMs });
  return {
    ...r,
    // 空的时候别留一句"以下是片段"却什么都没有（她本人 2026-11-25 提的）
    note: r.hits.length ? '以下只是原文片段和位置，没有摘要。' : '没找到。',
  };
}

// ---------------- 敏感词表（独立文件，含变更留痕） ----------------

export async function loadTerms(termFile) {
  try {
    const fh = await open(termFile, 'r');
    try {
      const { size } = await fh.stat();
      const buf = Buffer.alloc(size);
      await fh.read(buf, 0, size, 0);
      return buf.toString('utf8').split(/\r?\n/u).map((s) => s.trim()).filter(Boolean);
    } finally { await fh.close(); }
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
}

/** 每次改动都留痕：谁、何时、加了什么；留痕文件与词表放在一起，不进主库 */
export async function addTerm(termFile, term, who, now = Date.now()) {
  const t = String(term).trim();
  if (!t) throw new DiaryError('EMPTY_TERM');
  const list = await loadTerms(termFile);
  if (list.includes(t)) return { added: false, reason: 'ALREADY_PRESENT' };
  const fh = await open(termFile, 'a');
  try { await fh.write(`${t}\n`); } finally { await fh.close(); }
  const ch = await open(`${termFile}.changes.log`, 'a');
  try { await ch.write(`${new Date(now).toISOString()}\t${who}\t+\t${t}\n`); } finally { await ch.close(); }
  return { added: true, who, at: now };
}

export async function removeTerm(termFile, term, who, now = Date.now()) {
  const t = String(term).trim();
  const list = await loadTerms(termFile);
  if (!list.includes(t)) return { removed: false, reason: 'NOT_FOUND' };
  const next = list.filter((x) => x !== t);
  const fh = await open(termFile, 'w');
  try { await fh.write(next.length ? next.join('\n') + '\n' : ''); } finally { await fh.close(); }
  const ch = await open(`${termFile}.changes.log`, 'a');
  try { await ch.write(`${new Date(now).toISOString()}\t${who}\t-\t${t}\n`); } finally { await ch.close(); }
  return { removed: true, who, at: now };
}

/** 目录指纹：用于证明"一个字节都没写" */
export async function dirFingerprint(dir) {
  const out = [];
  const rec = async (d, base) => {
    for (const e of await readdir(d, { withFileTypes: true })) {
      const full = join(d, e.name);
      if (e.isDirectory()) { out.push(`D:${full.slice(base.length + 1)}`); await rec(full, base); }
      else {
        const st = await stat(full);
        out.push(`F:${full.slice(base.length + 1)}:${st.size}:${st.mtimeMs}`);
      }
    }
  };
  await rec(dir, dir);
  return out.sort().join('\n');
}
