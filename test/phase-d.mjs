// 阶段 D 验收：日记零副本流式扫描（D01–D15）
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { openDb } from '../src/db.mjs';
import { saveMemory } from '../src/store.mjs';
import { createMemoryPlugin } from '../src/adapter.mjs';
import {
  plan, scan, diarySearch, loadTerms, addTerm, removeTerm, dirFingerprint, MARKER, SNIPPET_MAX,
  approveScope, getScope, recordScope,
} from '../src/diary.mjs';

let pass = 0; const fails = [];
function ok(id, name, cond, extra) {
  if (cond) { pass++; console.log(`  ✓ ${id} ${name}`); }
  else { fails.push(`${id} ${name}${extra ? ' — ' + JSON.stringify(extra) : ''}`); console.log(`  ✗ ${id} ${name}`, extra ?? ''); }
}
async function throwsAsync(fn) { try { await fn(); return null; } catch (e) { return e; } }
const T = 1_700_000_000_000;
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

// 授权在库里，不在磁盘上：plan 把清单登记进 diary_scope，她 approve 之后 scan 才认。
// 测试统一走三步：plan(db) → approve(db) → scan(db, token)。
const dbFor = (dir) => openDb(`${dir}-scope.db`);
async function approve(dir, db, quote = '这一份，扫') {
  const p = await plan({ dir, full: true, db });
  approveScope(db, { token: p.scope_token, by: 'ops', forActor: 'xiangchu-mem', quote, quoteAt: Date.now() });
  return p.scope_token;
}
async function scanDir(dir, terms, extra = {}) {
  const db = dbFor(dir);
  const token = await approve(dir, db);
  return scan({ db, token, expectedRoot: dir, terms, confirm: true, ...extra });
}

function makeDiary() {
  const dir = mkdtempSync(join(tmpdir(), 'zx-diary-'));
  writeFileSync(join(dir, '2026-11-20.md'), [
    '# 2026-11-20',
    '',
    '今天下雨，坐在窗边听了一会儿。',
    '他发来一张照片，是路边的猫。',
    '我没回，过了一会儿才说「有点困」。',
    '',
    '晚上把毛衣洗了。',
  ].join('\n'));
  writeFileSync(join(dir, '2026-11-21.md'), [
    '# 2026-11-21',
    '',
    '牙疼，没跟他说。',
    'a.b 这个串只是测试正则元字符。',
  ].join('\n'));
  mkdirSync(join(dir, '本子'));
  writeFileSync(join(dir, '本子', '私事.md'), '这是本子里的内容，绝不能被扫到。\n他也在这一页。\n');
  mkdirSync(join(dir, '旧日记'));
  writeFileSync(join(dir, '旧日记', '2024-01-01.md'), '很久以前的一页。\n');
  writeFileSync(join(dir, 'not-diary.txt'), '不是 md，不该被扫。\n');
  return dir;
}

// ---------------- D01 / D14：只扫日记，绝不碰本子 ----------------
console.log('[D] 扫描范围');
{
  const dir = makeDiary();
  const p = await plan({ dir, full: true });
  const rels = p.files.map((f) => f.rel).sort();
  ok('D01', 'plan(full) 只列 .md 日记；本子（目录与文件名）一律排除',
    rels.includes('2026-11-20.md') && rels.includes('旧日记/2024-01-01.md')
    && !rels.some((r) => r.includes('本子')) && !rels.some((r) => r.endsWith('.txt')),
    rels);
  ok('D14', 'plan 只做 stat（清单里不含正文）',
    !JSON.stringify(p).includes('有点困') && p.files.every((f) => typeof f.size === 'number'),
    Object.keys(p));

  // 默认只给总数、预计耗时、前几个；跳过数为 0 时不报 excluded
  const brief = await plan({ dir });
  const clean = mkdtempSync(join(tmpdir(), 'zx-diary-clean-'));
  writeFileSync(join(clean, '2026-11.md'), '# 只有日记\n');
  const briefClean = await plan({ dir: clean });

  ok('D18', '默认 plan 只给摘要：总数 + 预计耗时 + 前 5 条；跳过数 0 时不出现 excluded 字段',
    brief.total_files === 3 && brief.sample.length <= 5 && !('files' in brief)
    && typeof brief.estimated_ms === 'number' && brief.estimated_ms >= 1
    && 'excluded' in brief && brief.excluded.dirs.length === 1        // 有跳过时照实报
    && !('excluded' in briefClean)                                     // 没有跳过就不报
    && !JSON.stringify(brief).includes('有点困'),
    { total: brief.total_files, estimated_ms: brief.estimated_ms, keys: Object.keys(brief), cleanKeys: Object.keys(briefClean) });
}

// ---------------- D02 / D04：只读 + 流式 ----------------
console.log('\n[D] 只读与流式');
{
  const dir = makeDiary();
  const big = join(dir, '2026-11-22.md');
  const chunkLine = '今天很平常，什么都没发生。\n';
  writeFileSync(big, '# 2026-11-22\n' + chunkLine.repeat(Math.ceil((5 * 1024 * 1024) / chunkLine.length)));

  const before = await dirFingerprint(dir);
  const r = await scanDir(dir, ['有点困']);
  const after = await dirFingerprint(dir);
  const listing = readdirSync(dir).sort();

  ok('D02', '扫描前后目录指纹完全一致（无临时文件、无 mtime 变化），命中只在日记里',
    before === after && !listing.some((f) => f.includes('.tmp'))
    && r.hits.every((h) => !h.file.includes('本子')),
    { same: before === after, hits: r.hits.length });

  ok('D04', '流式读取：单块 ≤ 64 KiB，5 MB 文件也没整份进内存',
    r.receipt.max_chunk_bytes > 0 && r.receipt.max_chunk_bytes <= 64 * 1024
    && r.receipt.bytes_read >= 5 * 1024 * 1024,
    { maxChunk: r.receipt.max_chunk_bytes, bytes: r.receipt.bytes_read });
}

// ---------------- D03：代码层约束 ----------------
console.log('\n[D] 代码层约束');
{
  const src = readFileSync(join(ROOT, 'src', 'diary.mjs'), 'utf8');
  // scan() 负责真正读日记，它体内不允许出现任何写/删 API（清单现在写进库，不写文件）
  const scanBody = src.slice(src.indexOf('export async function scan('), src.indexOf('export async function liveScan('));
  const writeApis = ['writeFile', 'createWriteStream', 'appendFile', 'rename', 'truncate', 'copyFile', 'unlink', 'rmdir'];
  const inScan = writeApis.filter((f) => scanBody.includes(f));
  const bannedAnywhere = ['appendFile', 'createWriteStream', 'rename', 'truncate', 'copyFile'].filter((f) => src.includes(f));
  ok('D03', 'scan() 体内没有任何写/删 API；diary.mjs 全文也没有追加/改名/截断/复制',
    scanBody.length > 100 && inScan.length === 0 && bannedAnywhere.length === 0, { inScan, bannedAnywhere });

  // plan 现在只 stat + 写库；日记目录必须一个字节都不变（连临时文件都不许）
  const dir = makeDiary();
  const before = await dirFingerprint(dir);
  await plan({ dir, full: true, db: dbFor(dir) });
  const after = await dirFingerprint(dir);
  ok('D24', 'plan() 不往日记目录写任何东西（清单登记在库里，指纹前后一致）',
    before === after && !readdirSync(dir).some((f) => f.includes('.tmp')), { same: before === after });
}

// ---------------- D20–D23 / D25–D27：授权在库里，磁盘上换清单无效 ----------------
console.log('\n[D] 授权范围不可变');
{
  const dir = makeDiary();
  const db = dbFor(dir);

  const noToken = await (async () => { try { await scan({ db, terms: ['有点困'], confirm: true }); return null; } catch (e) { return e.code; } })();
  ok('D20', '不带 token 的 scan 一律拒绝（SCOPE_REQUIRED），不会偷偷遍历目录',
    noToken === 'SCOPE_REQUIRED', { noToken });

  // 未 approve 之前不能扫
  const p = await plan({ dir, full: true, db });
  const notApproved = await (async () => { try { await scan({ db, token: p.scope_token, expectedRoot: dir, terms: ['有点困'], confirm: true }); return null; } catch (e) { return e.code; } })();
  ok('D26', 'plan 之后、她 approve 之前 → SCOPE_NOT_APPROVED（点头是库里的状态，不是口头）',
    notApproved === 'SCOPE_NOT_APPROVED', { notApproved });

  // 她确认后：目录里多出一个新文件，只扫清单内的
  approveScope(db, { token: p.scope_token, by: 'ops', forActor: 'xiangchu-mem', quote: '这一份，扫', quoteAt: 1_700_000_000_000 });
  writeFileSync(join(dir, '2026-11-23.md'), '牙疼，还有点困。\n');
  const r = await scan({ db, token: p.scope_token, expectedRoot: dir, terms: ['牙疼', '有点困'], confirm: true });
  ok('D22', '确认后新增的文件不在清单里 → 不被扫描（scanned_files 与命中都不含它）',
    !r.receipt.scanned_files.includes('2026-11-23.md')
    && r.receipt.scanned_files.length === 3
    && r.hits.every((h) => !h.file.endsWith('2026-11-23.md')),
    { scanned: r.receipt.scanned_files, hits: r.hits.length });

  // C 方案细则：回执必须带"她那句话"的原话与时间，且 initiated_by 恒为 ops
  ok('D32', '回执带她的原话/时间与 initiated_by=ops（运维代点），不含"她本人确认"的伪造空间',
    r.receipt.approval_quote === '这一份，扫'
    && r.receipt.quote_at === 1_700_000_000_000
    && r.receipt.initiated_by === 'ops'
    && r.receipt.file_count === 3 && typeof r.receipt.duration_ms === 'number'
    && typeof r.receipt.suggestIndex !== 'undefined',
    { quote: r.receipt.approval_quote, at: r.receipt.quote_at, by: r.receipt.initiated_by });

  // 字段名本身要能单独被引用：approved_by 是"谁点的"，approved_for 才是"用谁的身份"
  ok('D32b', 'approved_by 记实际点的人（ops），approved_for 记授权身份（xiangchu-mem）——approved_by 单独摘出去也不是假话',
    r.receipt.approved_by === 'ops' && r.receipt.approved_for === 'xiangchu-mem',
    { approved_by: r.receipt.approved_by, approved_for: r.receipt.approved_for });

  // 谁点的这一格不能空着
  const noApprover = (() => { try { approveScope(db, { token: p.scope_token, quote: '这一份，扫' }); return null; } catch (e) { return e.code; } })();
  ok('D34', '不记实际点的人一律拒绝（APPROVER_REQUIRED），不许留一格空白靠上下文猜', noApprover === 'APPROVER_REQUIRED', { noApprover });

  // 不带原话的批准一律拒绝（空话不算点头）
  const noQuote = (() => { try { approveScope(db, { token: p.scope_token, by: 'ops', forActor: 'xiangchu-mem' }); return null; } catch (e) { return e.code; } })();
  ok('D33', '没有她原话的 approve 直接拒（QUOTE_REQUIRED）', noQuote === 'QUOTE_REQUIRED', { noQuote });

  // 磁盘上伪造一份"自洽清单"文件，scan 完全不看它
  const fake = join(dir, '..', `fake-${Date.now()}.json`);
  writeFileSync(fake, JSON.stringify({ dir, token: p.scope_token, files: [{ rel: '本子/私事.md', size: 30 }] }));
  const forged = await (async () => { try { await scan({ db, token: 'deadbeefdeadbeef', expectedRoot: dir, terms: ['他'], confirm: true }); return null; } catch (e) { return e.code; } })();
  ok('D25', '库里没有的 token 一律 SCOPE_UNKNOWN——磁盘上的清单文件不是授权，伪造它无效',
    forged === 'SCOPE_UNKNOWN', { forged });

  // 确认后文件内容变长：整次拒扫
  const dir2 = makeDiary();
  const db2 = dbFor(dir2);
  const token2 = await approve(dir2, db2);
  writeFileSync(join(dir2, '2026-11-21.md'), readFileSync(join(dir2, '2026-11-21.md'), 'utf8') + '\n后来补了一句牙疼。\n');
  const changed = await (async () => { try { await scan({ db: db2, token: token2, expectedRoot: dir2, terms: ['牙疼'], confirm: true }); return null; } catch (e) { return e.code; } })();
  ok('D21', '确认后文件内容变长 → FILE_CHANGED，整次拒扫而不是扫一半',
    changed === 'FILE_CHANGED', { changed });

  // 清单根目录与实例不一致（换了目录/挂错）：拒绝
  const dir3 = makeDiary();
  const db3 = dbFor(dir3);
  const token3 = await approve(dir3, db3);
  const otherRoot = await (async () => { try { await scan({ db: db3, token: token3, expectedRoot: '/somewhere/else', terms: ['牙疼'], confirm: true }); return null; } catch (e) { return e.code; } })();
  ok('D27', '清单根目录与当前实例不一致 → ROOT_CHANGED（防把别的目录冒充日记目录）',
    otherRoot === 'ROOT_CHANGED', { otherRoot });

  // 回归修复：内容变了重新 plan 必须得到新版本，能重新批准并扫描（旧 token 报 FILE_CHANGED）
  const dir5 = makeDiary();
  const db5 = dbFor(dir5);
  const t1 = await approve(dir5, db5);
  writeFileSync(join(dir5, '2026-11-21.md'), readFileSync(join(dir5, '2026-11-21.md'), 'utf8') + '\n后来又补了一句牙疼。\n');
  const stale = await (async () => { try { await scan({ db: db5, token: t1, expectedRoot: dir5, terms: ['牙疼'], confirm: true }); return null; } catch (e) { return e.code; } })();
  const p2 = await plan({ dir: dir5, full: true, db: db5 });
  approveScope(db5, { token: p2.scope_token, by: 'ops', forActor: 'xiangchu-mem', quote: '这一份，扫' });
  const fresh = await scan({ db: db5, token: p2.scope_token, expectedRoot: dir5, terms: ['牙疼'], confirm: true });
  ok('D31', '文件变长后重新 plan 得到新版本：旧 token 报 FILE_CHANGED，新 token 批准后能正常扫',
    stale === 'FILE_CHANGED' && p2.scope_token !== t1 && fresh.receipt.file_count === 3,
    { stale, newToken: p2.scope_token !== t1, files: fresh.receipt.file_count });

  // off 下日记入口也要拒（不只是 status 例外）
  const db4 = openDb(`${dir3}-off.db`);
  const plug = createMemoryPlugin(db4, { diaryDir: dir3, allowedNamespaces: ['personal'] });
  db4.prepare("UPDATE policy SET mode='off' WHERE id=1").run();
  const offPlan = await (async () => { try { await plug.tools.diary_plan({ actor: 'xiangchu-mem', role: 'chat' }); return null; } catch (e) { return e.code; } })();
  const offSearch = await (async () => { try { await plug.tools.diary_search({ actor: 'xiangchu-mem', role: 'chat' }, { q: '牙疼', confirm: true }); return null; } catch (e) { return e.code; } })();
  ok('D29', 'off 下 diary_plan / diary_search 都报 MODE_OFF（停用后日记也不许检索）',
    offPlan === 'MODE_OFF' && offSearch === 'MODE_OFF', { offPlan, offSearch });
  db4.prepare("UPDATE policy SET mode='read_write' WHERE id=1").run();

  // 同一凭证换 actor 不能冒充她：日记能力绑定实例身份，不认请求体自报
  const asHer = await (async () => { try { return await plug.tools.diary_plan({ actor: 'xiangchu-mem', role: 'chat' }); } catch (e) { return { code: e.code }; } })();
  const asAdmin = await (async () => { try { await plug.tools.diary_plan({ actor: 'operator', role: 'admin' }); return null; } catch (e) { return e.code; } })();
  ok('D30', '实例身份是 xiangchu-mem 时她能拿清单；同一进程里改成 operator/admin 一律 FORBIDDEN',
    asHer?.scope_token && asAdmin === 'FORBIDDEN', { got: Boolean(asHer?.scope_token), asAdmin });
}
function recordScopeAttempt(db, token) {
  // 直接调用 recordScope 模拟"再 plan 一次同名清单"
  return recordScope(db, { root: '/tmp/x', files: [{ rel: 'a.md', size: 1 }], token });
}

// ---------------- D05 / D06 / D13：只打标记、日志脱敏、片段截断 ----------------
console.log('\n[D] 输出纪律');
{
  const dir = makeDiary();
  const r = await scanDir(dir, ['有点困']);
  const hit = r.hits[0];
  const keys = Object.keys(hit).sort().join(',');
  ok('D05', '命中只含 文件/行号/偏移/片段/标记，没有摘要也没有语义判断',
    keys === 'file,line,marker,offset,snippet' && hit.marker === MARKER
    && !('summary' in hit) && !('private' in hit) && !('confidence' in hit),
    { keys, marker: hit.marker });

  const receiptText = JSON.stringify(r.receipt);
  ok('D06', '回执/日志只有计数与耗时，不含正文或敏感词',
    !receiptText.includes('有点困') && !receiptText.includes('有点困'.slice(0, 2) + '，没跟他说')
    && /file_count/.test(receiptText) && /duration_ms/.test(receiptText),
    Object.keys(r.receipt));

  ok('D13', '片段 ≤ 200 字、带上下行、行号指向命中行',
    [...hit.snippet].length <= SNIPPET_MAX
    && hit.snippet.includes('有点困') && hit.snippet.includes('他发来一张照片')
    && hit.line === 5,
    { len: [...hit.snippet].length, line: hit.line, snippet: hit.snippet });
}

// ---------------- D07：不确认不扫 ----------------
console.log('\n[D] 扫描透明');
{
  const dir = makeDiary();
  const noConfirm = await throwsAsync(() => scan({ scopeFile: '/nonexistent.json', terms: ['有点困'] }));
  const p = await plan({ dir });
  const r = await scanDir(dir, ['有点困']);
  ok('D07', '未确认 → CONFIRM_REQUIRED；确认后回执列出扫了哪些文件',
    noConfirm?.code === 'CONFIRM_REQUIRED'
    && r.receipt.file_count === p.total_files
    && r.receipt.scanned_files.length === p.total_files,
    { err: noConfirm?.code, files: r.receipt.file_count });
}

// ---------------- D08：敏感词表独立 + 留痕 ----------------
console.log('\n[D] 敏感词表');
{
  const dir = mkdtempSync(join(tmpdir(), 'zx-terms-'));
  const termFile = join(dir, '敏感词.txt');
  await addTerm(termFile, '他', 'xiangchu-mem', T);
  const dup = await addTerm(termFile, '他', 'operator', T + 1);
  await addTerm(termFile, '毛衣', 'operator', T + 2);
  const rem = await removeTerm(termFile, '毛衣', 'xiangchu-mem', T + 3);
  const terms = await loadTerms(termFile);
  const changeLog = readFileSync(`${termFile}.changes.log`, 'utf8').trim().split('\n');

  const db = openDb(':memory:');
  saveMemory(db, { kind: 'event', body: '一条普通记忆', evidence: 'heard' }, { role: 'admin', grantedFields: ['kind','body','evidence'] }, T);
  const dbDump = JSON.stringify(db.prepare('SELECT * FROM mem').all());
  db.close();

  ok('D08', '词表独立文件、增删留痕（谁/何时）、重复不重复记，且主库不含词表内容',
    terms.join(',') === '他' && dup.added === false && rem.removed === true
    && changeLog.length === 3 && changeLog.every((l) => /\d{4}-\d\d-\d\dT/.test(l) && /\t(operator|xiangchu-mem)\t/.test(l))
    && !dbDump.includes('毛衣') && !dbDump.includes('敏感词'),
    { terms, changeLog: changeLog.length });
}

// ---------------- D09 / D11：纯字符串匹配 + 索引阈值提示 ----------------
console.log('\n[D] 匹配与阈值');
{
  const dir = makeDiary();
  const regexLike = await scanDir(dir, ['a.b']);
  const plain = await scanDir(dir, ['牙疼']);
  ok('D09', '纯字符串匹配：a.b 不会命中 axb；牙疼 正常命中',
    regexLike.hits.length === 1 && regexLike.hits[0].snippet.includes('a.b')
    && plain.hits.length === 1,
    { regex: regexLike.hits.length, plain: plain.hits.length });

  // 这么小的目录常在 1 ms 内扫完，Date.now() 的分辨率会把耗时记成 0，
  // 「超过 0 ms」就成了随机结果。推进式 now 让判定与时钟精度无关。
  let tick = 0;
  const fast = await scanDir(dir, ['牙疼'], { thresholdMs: 0, now: () => (tick += 5) });
  const lenient = await scanDir(dir, ['牙疼'], { thresholdMs: 600_000 });
  ok('D11', '超阈值只提示"可重开索引讨论"，不自动建索引',
    fast.suggestIndex === true && lenient.suggestIndex === false
    && !('index' in fast) && Object.keys(fast).sort().join(',') === 'hits,receipt,suggestIndex',
    { fast: fast.suggestIndex, lenient: lenient.suggestIndex });
}

// ---------------- D10 / D12 / D15：权限、零落库、碎片无检索 ----------------
console.log('\n[D] 权限与零落库');
{
  const dir = makeDiary();
  const db = openDb(':memory:');
  saveMemory(db, { kind: 'event', body: '扫描前的记忆', evidence: 'heard' }, { role: 'admin', grantedFields: ['kind','body','evidence'] }, T);
  const h0 = createHash('sha256').update(JSON.stringify(db.prepare('SELECT * FROM mem').all())).digest('hex');
  const plugin = createMemoryPlugin(db, { allowedNamespaces: ['personal'], diaryDir: dir });

  const adminErr = await throwsAsync(() => plugin.tools.diary_search({ role: 'admin', actor: 'operator' }, { q: '有点困', confirm: true }));
  const planErr = await throwsAsync(() => plugin.tools.diary_plan({ role: 'admin', actor: 'operator' }));
  const hers = await plugin.tools.diary_search({ role: 'chat', actor: 'xiangchu-mem' }, { q: '有点困', confirm: true });

  const h1 = createHash('sha256').update(JSON.stringify(db.prepare('SELECT * FROM mem').all())).digest('hex');
  const toolNames = Object.keys(plugin.tools).join(',');

  ok('D10', '日记检索只有本人实例能用；管理员/admin 一律 FORBIDDEN（连清单都不给）',
    adminErr?.code === 'FORBIDDEN' && planErr?.code === 'FORBIDDEN' && hers.hits.length === 1,
    { admin: adminErr?.code, plan: planErr?.code, hers: hers.hits.length });

  ok('D12', '扫描不落库：主库逐行哈希不变，返回里没有持久化痕迹',
    h0 === h1 && !JSON.stringify(hers.receipt).includes('index'),
    { same: h0 === h1 });

  ok('D15', '内心碎片连检索接口都没有：tools 里无 fragment 相关入口',
    !/fragment/i.test(toolNames) && !toolNames.includes('diary_cache'),
    toolNames);

  // 实时检索是"她问什么就找什么"，不该借用词表扫描的固定标记
  const hitKeys = Object.keys(hers.hits[0]).sort().join(',');
  const emptyQ = await throwsAsync(() => plugin.tools.diary_search({ role: 'chat', actor: 'xiangchu-mem' }, { q: '   ' }));
  const none = await plugin.tools.diary_search({ role: 'chat', actor: 'xiangchu-mem' }, { q: '榴莲' });
  ok('D35', '实时检索不带 marker（那是词表扫描的语义）；空词报 EMPTY_QUERY；查不到返回空结果而不是报错',
    !('marker' in hers.hits[0]) && hitKeys === 'file,line,offset,snippet'
    && emptyQ?.code === 'EMPTY_QUERY'
    && none.hits.length === 0 && none.receipt.hit_count === 0 && none.receipt.file_count > 0
    && none.note === '没找到。',
    { hitKeys, empty: emptyQ?.code, noneHits: none.hits.length, note: none.note });

  // 片段不让人自己过滤 markdown 与行首日期
  const mdDir = mkdtempSync(join(tmpdir(), 'zx-md-'));
  writeFileSync(join(mdDir, '2026-11.md'), [
    '**11-23 19:02**', '今天第一次给他做了声音。', '',
    '**11-23 21:12**', '声音成了。', '',
  ].join('\n'));
  const md = await diarySearch({ dir: mdDir, q: '声音', ctx: { actor: 'xiangchu-mem', role: 'chat' }, db });
  ok('D36', '片段只抹 `**`，日期保留并和正文排成一行（11-23 19:02 正文…），行号/偏移不动',
    md.hits.length === 2
    && md.hits.every((h) => !h.snippet.includes('**'))
    && md.hits[0].snippet === '11-23 19:02 今天第一次给他做了声音。'
    && md.hits[1].snippet === '11-23 21:12 声音成了。'
    && md.hits[0].line === 2 && md.hits[1].line === 5,
    { snippets: md.hits.map((h) => h.snippet), lines: md.hits.map((h) => h.line) });
  db.close();
}

// ---------------- D19：命令行壳的默认行为 ----------------
console.log('\n[D] 命令行壳');
{
  const { execFileSync } = await import('node:child_process');
  const dir = makeDiary();
  const dbPath = `${dir}-cli.db`;
  const cli = join(ROOT, 'src', 'plan-diary.mjs');
  const summary = JSON.parse(execFileSync(process.execPath, [cli, '--db', dbPath, '--dir', dir, '--full'], { encoding: 'utf8' }));
  let scanErr = null;
  try { execFileSync(process.execPath, [cli, '--db', dbPath, '--scan'], { encoding: 'utf8', stdio: 'pipe' }); }
  catch (e) { scanErr = e; }
  let approveErr = null;
  try { execFileSync(process.execPath, [cli, '--db', dbPath, '--approve', '--token', summary.scope_token, '--by', 'operator'], { encoding: 'utf8', stdio: 'pipe' }); }
  catch (e) { approveErr = e; }
  ok('D19', 'CLI：plan 默认不含正文；缺 --confirm 非零退出；CLI 不提供 approve（批准只能走 daemon）',
    summary.total_files === 3 && summary.registered === true && summary.approved === false
    && !('hits' in summary) && !JSON.stringify(summary).includes('有点困')
    && scanErr !== null && /CONFIRM_REQUIRED/.test(String(scanErr.stderr ?? scanErr.message))
    && approveErr !== null && /APPROVE_NOT_ALLOWED_ON_CLI/.test(String(approveErr.stderr ?? approveErr.message)),
    { total: summary.total_files, scanErr: String(scanErr?.stderr ?? '').slice(0, 60), approveErr: String(approveErr?.stderr ?? '').slice(0, 60) });
}

console.log(`\n===== 阶段 D：${pass} 通过 / ${fails.length} 失败 =====`);
if (fails.length) { for (const f of fails) console.log('  FAIL ' + f); process.exit(1); }
