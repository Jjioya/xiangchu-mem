// 阶段 B+1：原始对话入库链路（W01–W08）
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, setConfig, EXPECTED } from '../src/db.mjs';
import {
  ingestRaw, importSession, listSessions, getTranscript, exportSession, archiveSearch,
} from '../src/store.mjs';
import { openDb as _open } from '../src/db.mjs';

let pass = 0; const fails = [];
function ok(id, name, cond, extra) {
  if (cond) { pass++; console.log(`  ✓ ${id} ${name}`); }
  else { fails.push(`${id} ${name}${extra ? ' — ' + JSON.stringify(extra) : ''}`); console.log(`  ✗ ${id} ${name}`, extra ?? ''); }
}
function throws(fn) { try { fn(); return null; } catch (e) { return e; } }
const ctxAdmin = { role: 'admin' };

console.log('[B+1] 入库链路');
{
  const db = openDb(':memory:');
  const base = {
    source_instance_id: 'web', source_message_id: 'b1-1', session_id: 'sX',
    ts: 1_700_000_000_000, role: 'user', body: '今天牙疼',
  };

  // W01：事务性 —— 中途失败不留半条（journal 与正表同生共死）
  const bad = throws(() => ingestRaw(db, { ...base, role: 'bogus' }));
  const j0 = db.prepare('SELECT COUNT(*) n FROM ingest_journal').get().n;
  const r0 = db.prepare('SELECT COUNT(*) n FROM raw_message').get().n;
  ok('W01', '违反 CHECK 时整笔回滚：既无 journal 行也无消息行',
    bad !== null && j0 === 0 && r0 === 0, { err: bad?.code, j0, r0 });

  // W02：重试复用 ingest_id（失败后重试、成功后重放）
  const first = ingestRaw(db, base);
  const replay = ingestRaw(db, base);
  const jrow = db.prepare('SELECT ingest_id, attempts FROM ingest_journal WHERE source_message_id=?').get('b1-1');
  ok('W02a', '重试不换身份：重放返回同一 ingest_id 且判 duplicate',
    replay.status === 'duplicate' && replay.ingest_id === first.ingest_id, { first, replay });
  ok('W02b', 'journal 记录尝试次数（成功1次 + 重放1次 = 2）', jrow.attempts === 2, jrow);

  // W03：乱序批量导入按 ts 排序
  const msgs = [
    { source_message_id: 'b3-3', ts: 1_700_000_000_030, role: 'assistant', body: '第三条' },
    { source_message_id: 'b3-1', ts: 1_700_000_000_010, role: 'user', body: '第一条' },
    { source_message_id: 'b3-2', ts: 1_700_000_000_020, role: 'assistant', body: '第二条' },
  ];
  const imp = importSession(db, { session_id: 'sB3', messages: msgs });
  const tr = getTranscript(db, { session_id: 'sB3' });
  ok('W03', '乱序输入 → 入库后按 ts 升序还原',
    imp.inserted === 3 && tr.messages.map((m) => m.body).join('|') === '第一条|第二条|第三条',
    { imp, order: tr.messages.map((m) => m.body) });

  // W03b：重放整批 → 全部 duplicate，不新增
  const imp2 = importSession(db, { session_id: 'sB3', messages: msgs });
  ok('W03b', '整批重放全部幂等', imp2.inserted === 0 && imp2.duplicate === 3, imp2);

  // W04：会话还原与输入逐条一致
  const tr2 = getTranscript(db, { session_id: 'sB3' });
  const expect = [...msgs].sort((a, b) => a.ts - b.ts);
  const sameRoles = tr2.messages.every((m, i) => m.role === expect[i].role && m.body === expect[i].body && m.ts === expect[i].ts);
  ok('W04', '角色/正文/时间逐条一致，total 正确', sameRoles && tr2.total === 3, { total: tr2.total });

  // W05：会话清单 + 分页
  const list = listSessions(db, { namespace: 'personal' });
  const page1 = getTranscript(db, { session_id: 'sB3', limit: 2, offset: 0 });
  const page2 = getTranscript(db, { session_id: 'sB3', limit: 2, offset: 2 });
  const desc = getTranscript(db, { session_id: 'sB3', order: 'desc' });
  ok('W05', '会话清单聚合 + 分页 + 倒序',
    list.some((s) => s.session_id === 'sB3' && s.message_count === 3)
    && page1.messages.length === 2 && page2.messages.length === 1
    && desc.messages[0].ts === 1_700_000_000_030,
    { list: list.map((s) => [s.session_id, s.message_count]), p1: page1.messages.length, p2: page2.messages.length });

  // W08：打码发生在入库前
  const m = ingestRaw(db, { ...base, source_message_id: 'b8-1', body: '我的 key 是 sk-abcdefghijklmnopqrstuvwxyz0123456789 记住' });
  const row = db.prepare('SELECT body, masked FROM raw_message WHERE id=?').get(m.id);
  const leak = archiveSearch(db, { q: 'abcdefghij', namespace: 'personal', allowedNamespaces: ['personal'] });
  const intact = archiveSearch(db, { q: '记住', namespace: 'personal', allowedNamespaces: ['personal'] });
  ok('W08', '原文 key 片段 0 命中，句子其余部分仍可检索',
    row.masked === 1 && leak.rows.length === 0 && intact.rows.length === 1,
    { masked: row.masked, leak: leak.rows.length, intact: intact.rows.length });

  db.close();
}

// W06：patch 3 → 4 迁移
console.log('\n[B+1] 版本迁移');
{
  const dir = mkdtempSync(join(tmpdir(), 'zx-b1-'));
  const p = join(dir, 'm.db');
  const db = openDb(p);
  ingestRaw(db, {
    source_instance_id: 'web', source_message_id: 'mig-1', session_id: 'sM',
    ts: 1_700_000_000_000, role: 'user', body: '迁移前写入的一条',
  });
  db.exec('DROP TABLE ingest_journal');
  db.prepare("UPDATE schema_meta SET v='3' WHERE k='patch'").run();
  db.close();

  const db2 = _open(p);
  const patch = db2.prepare("SELECT v FROM schema_meta WHERE k='patch'").get().v;
  const hasJournal = db2.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE type='table' AND name='ingest_journal'").get().n === 1;
  const kept = db2.prepare('SELECT COUNT(*) n FROM raw_message').get().n;
  const jn = db2.prepare('SELECT COUNT(*) n FROM ingest_journal').get().n;
  const jSame = db2.prepare(`SELECT COUNT(*) n FROM ingest_journal j JOIN raw_message r
    ON r.ingest_id=j.ingest_id AND r.source_message_id=j.source_message_id`).get().n;
  const from = db2.prepare("SELECT value FROM config WHERE key='meta.last_migrated_from'").get();
  ok('W06', `patch=3 旧库升到 ${EXPECTED.patch}：补表、回填 journal、留痕、数据不丢`,
    patch === EXPECTED.patch && hasJournal && kept === 1 && jn === 1 && jSame === 1 && from?.value?.includes('patch-3'),
    { patch, hasJournal, kept, jn, jSame, from: from?.value });
  db2.close();
}

// W07：导出默认禁 + admin 才可
console.log('\n[B+1] 导出闸门');
{
  const db = openDb(':memory:');
  importSession(db, { session_id: 'sE', messages: [{ source_message_id: 'e1', ts: 1_700_000_000_000, role: 'user', body: '导出测试' }] });
  const deny = throws(() => exportSession(db, { session_id: 'sE' }, { role: 'admin' }));
  setConfig(db, 'archive.export_enabled', true, ctxAdmin);
  const forbid = throws(() => exportSession(db, { session_id: 'sE' }, { role: 'chat' }));
  const out = exportSession(db, { session_id: 'sE' }, { role: 'admin' });
  ok('W07', '默认 EXPORT_DISABLED；开启后非 admin FORBIDDEN；admin 成功',
    deny?.code === 'EXPORT_DISABLED' && forbid?.code === 'FORBIDDEN_EXPORT' && out.count === 1,
    { deny: deny?.code, forbid: forbid?.code, count: out?.count });
  db.close();
}

console.log(`\n===== B+1 结果：${pass} 通过 / ${fails.length} 失败 =====`);
if (fails.length) { for (const f of fails) console.log('  FAIL ' + f); process.exit(1); }
