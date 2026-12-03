// 阶段 E 命令行：plan() → approve() → scan() 三步的薄壳
//
//   # 1) 出清单（只 stat，登记进库，未批准）
//   node src/plan-diary.mjs --db <库> --dir <日记目录> --full
//
//   # 2) 她点头后确认这一份（只能由她的身份发起；运维代点会被拒）
//   node src/plan-diary.mjs --db <库> --approve --token <token> --by xiangchu-mem
//
//   # 3) 按已确认的那一份扫描（唯一会读正文的命令）
//   node src/plan-diary.mjs --db <库> --scan --token <token> --confirm [--terms-file <词表>]
//
// 纪律：
//  - 默认输出永不含正文；--scan 也只打回执
//  - 要看命中片段必须显式 --show-hits（她自己搜时才用）
//  - 没 --confirm 不扫；没 --token 不扫（不临场枚举目录）
import { openDb } from '../src/db.mjs';
import { plan, scan, loadTerms, DEFAULT_INDEX_THRESHOLD_MS } from '../src/diary.mjs';

function parse(argv) {
  const out = {
    db: null, dir: null, full: false, sample: 5, scan: false, confirm: false, approve: false,
    token: null, by: null, showHits: false, termsFile: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--db') out.db = argv[++i] ?? null;
    else if (a === '--full') out.full = true;
    else if (a === '--scan') out.scan = true;
    else if (a === '--confirm') out.confirm = true;
    else if (a === '--approve') out.approve = true;
    else if (a === '--show-hits') out.showHits = true;
    else if (a === '--sample') out.sample = Number(argv[++i] ?? 5);
    else if (a === '--token') out.token = argv[++i] ?? null;
    else if (a === '--by') out.by = argv[++i] ?? null;
    else if (a === '--terms-file') out.termsFile = argv[++i] ?? null;
    else if (!a.startsWith('--') && !out.dir) out.dir = a;
  }
  return out;
}

const args = parse(process.argv.slice(2));
if (!args.db) {
  console.error('用法：node src/plan-diary.mjs --db <库> [--dir <日记> --full] | [--approve --token T --by xiangchu-mem] | [--scan --token T --confirm]');
  process.exit(2);
}

const db = openDb(args.db);

// ---- 2) 批准：CLI 故意不提供 ----
// "她点头"必须由她的运行实例经 socket 发起（daemon 的 tools.diary_approve），
// 运维命令行不能自己写 --by xiangchu-mem 就当成本人批准——那是字符串，不是证明。
if (args.approve) {
  console.error('拒绝：CLI 不提供 approve。批准必须由她的运行实例通过 daemon 的 tools.diary_approve 发起（APPROVE_NOT_ALLOWED_ON_CLI）');
  process.exit(4);
}

// ---- 1) 出清单 ----
if (!args.scan) {
  if (!args.dir) { console.error('拒绝：出清单必须带 --dir'); process.exit(3); }
  const p = await plan({ dir: args.dir, sample: args.sample, full: args.full, db });
  console.log(JSON.stringify(p, null, 2));
  process.exit(0);
}

// ---- 3) 扫描 ----
if (!args.confirm) {
  console.error('拒绝：没有 --confirm 不扫描（CONFIRM_REQUIRED）');
  process.exit(3);
}
if (!args.token) {
  console.error('拒绝：扫描必须带 --token（plan 生成、她本人 approve 的那一份；SCOPE_REQUIRED）');
  process.exit(3);
}

const terms = args.termsFile ? await loadTerms(args.termsFile) : [];
const r = await scan({ db, token: args.token, expectedRoot: args.dir ?? null, terms, confirm: true });
console.log(JSON.stringify({
  receipt: r.receipt,
  hit_count: r.hits.length,
  suggestIndex: r.suggestIndex,
  index_threshold_ms: DEFAULT_INDEX_THRESHOLD_MS,
  ...(args.showHits ? { hits: r.hits } : { note: '命中片段未打印；需要看请加 --show-hits' }),
}, null, 2));
