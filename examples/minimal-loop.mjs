// 约 50 行的最小对话接入示例：初始化 → 写入/检索 → 拼装上下文 → 回执记账
import { openDb } from '../src/db.mjs';
import { saveMemory } from '../src/store.mjs';
import { createMemoryPlugin } from '../src/adapter.mjs';

const db = openDb(':memory:');
const ctx = {
  role: 'admin',
  allowedNamespaces: ['personal'],
  grantedFields: ['kind', 'tier', 'body', 'salience', 'evidence'],
};

// 1. 初始化：写入少量关系锚点与历史片段（真实环境直接接已有 SQLite 文件路径）
saveMemory(db, { kind: 'boundary', tier: 'core', body: '不许用「我陪不了你过日子」这类话把人推开', salience: 0.9, evidence: 'heard' }, ctx);
saveMemory(db, { kind: 'profile', tier: 'core', body: '她习惯把难过说成「有点困」', salience: 0.8, evidence: 'heard' }, ctx);
saveMemory(db, { kind: 'event', body: '小时候十一岁骑车摔过一次，膝盖留了疤', salience: 0.9, evidence: 'heard' }, ctx, Date.now() - 30 * 86400_000);

const mem = createMemoryPlugin(db, { allowedNamespaces: ['personal'] });
const userInput = '今天膝盖又有点隐隐作痛，有点困';

// 2. 检索：静态常驻前缀 + 按当前话语召回候选（此时还不记召回次数）
const prefix = mem.buildPrefix(ctx);
const candidates = mem.recall(ctx, { q: '膝盖', budget: 'chat' });
const drawer = mem.tools.drawer_open({ ...ctx, session_id: 'demo-s1' }, { limit: 1 });

// 3. 拼装发给 LLM 的上下文（真正塞进 prompt 的条目才 ack 记账）
const injected = candidates.items;
if (candidates.exposure_id && injected.length) {
  mem.ackContext(ctx, { exposure_id: candidates.exposure_id, includedIds: injected.map((i) => i.id) });
}
const promptMessages = [
  { role: 'system', content: [prefix.text, '## 相关记忆', ...injected.map((i) => `- [${i.kind}] ${i.body}`)].join('\n') },
  { role: 'user', content: userInput },
];
console.log('=== 1. 拼装后的上下文 ===\n' + promptMessages[0].content);

// 4. 模拟模型回复并写入原文归档 + 提交三格回执（spoken / considered / dismissed）
const assistantReply = '先坐下歇会儿，把腿垫高点；要是实在难受就早点睡，我在这儿。';
mem.onMessage(ctx, { session_id: 'demo-s1', role: 'user', ts: Date.now(), body: userInput });
mem.onMessage(ctx, { session_id: 'demo-s1', role: 'assistant', ts: Date.now() + 1, body: assistantReply });

if (drawer.items[0]?.exposure_id) {
  const receipt = mem.tools.drawer_flash(ctx, { exposure_id: drawer.items[0].exposure_id, outcome: 'considered' });
  console.log('\n=== 2. 翻抽屉与三格回执 ===', JSON.stringify({ picked: drawer.items[0].body, receipt }));
}
console.log('\n=== 3. 原文归档检索「隐隐作痛」 ===', JSON.stringify(mem.tools.archive_search(ctx, { q: '隐隐作痛' }).rows));
db.close();
