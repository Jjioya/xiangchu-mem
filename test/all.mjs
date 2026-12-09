// 串行跑三个阶段，汇总结果；任一失败则退出码 1
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const suites = [
  ['阶段 B   schema/闪回/删除/派生', 'run.mjs'],
  ['阶段 B+1 入库链路/会话还原', 'phase-b1.mjs'],
  ['阶段 C   宿主调用桩', 'phase-c.mjs'],
  ['阶段 H   冻结项加固（第一轮复核 11 条）', 'phase-h.mjs'],
  ['阶段 I   负向矩阵（第二轮复核 P0/P1）', 'phase-i.mjs'],
  ['阶段 D   日记零副本扫描', 'phase-d.mjs'],
  ['阶段 F   OR 兜底只降级追加', 'phase-fts-or.mjs'],
  ['阶段 E   守护进程自检（read_only/权限/单写者锁）', 'phase-e-daemon.mjs'],
  ['阶段 M   MCP 展示层不泄露内部数值', 'phase-mcp.mjs'],
  ['阶段 S4  0.4 schema 迁移与约束', 'phase-schema-v4.mjs'],
  ['阶段 S5  覆盖链与环检测', 'phase-supersede.mjs'],
];

let failed = 0;
let passed = 0;
for (const [label, file] of suites) {
  const t0 = Date.now();
  try {
    const out = execFileSync(process.execPath, [join(HERE, file)], { encoding: 'utf8' });
    const counts = [...out.matchAll(/(\d+)\s*通过/g)];
    if (counts.length) passed += Number(counts.at(-1)[1]);
    const line = out.trim().split('\n').filter((l) => l.includes('结果')).pop() ?? '';
    console.log(`✓ ${label}  ${line.replace(/^=+\s*|\s*=+$/g, '')}  (${Date.now() - t0} ms)`);
  } catch (e) {
    failed++;
    console.log(`✗ ${label}  失败`);
    console.log((e.stdout ?? '').split('\n').filter((l) => l.includes('✗') || l.includes('FAIL')).join('\n'));
  }
}
console.log(failed
  ? `\n总计：${suites.length - failed}/${suites.length} 套通过 · ${passed} 条断言通过`
  : `\n总计：${suites.length}/${suites.length} 套全绿 · ${passed} 条断言通过`);
process.exit(failed ? 1 : 0);
